import { UnrecoverableError, type Job, type Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { ZodError } from 'zod';
import {
  applyStatusUpdate,
  applyTemplateStatusUpdate,
  attributeCampaign,
  drainQueue,
  handleApprovalReply,
  handoffConversation,
  notifyAssignedAgent,
  processInboundMessage,
  recognizeStaffByPhone,
  runBot,
  sendSystem,
  staffStatusReply,
  type ApprovalDeps,
  type BotRunnerDeps,
} from '@crm/core';
import { webhookEvents, type Db } from '@crm/db';
import { SOCKET_EVENTS } from '@crm/shared';
import { parseWebhook, type WhatsAppClient } from '@crm/whatsapp';
import type { Publisher } from '../realtime';

export interface IncomingDeps {
  db: Db;
  log: Logger;
  publisher: Publisher;
  mediaQueue: Queue;
  /** null while Meta credentials are not configured */
  whatsapp: WhatsAppClient | null;
  phoneNumberId: string | null;
  /** null disables the bot (e.g. WhatsApp not configured) */
  bot: BotRunnerDeps | null;
  /** order approval by WhatsApp buttons */
  approvals: ApprovalDeps | null;
}

export function createIncomingProcessor(deps: IncomingDeps) {
  const { db, log, publisher, mediaQueue, whatsapp, phoneNumberId, bot, approvals } = deps;

  return async (job: Job<{ eventId: string }>) => {
    const { eventId } = job.data;
    const [event] = await db.select().from(webhookEvents).where(eq(webhookEvents.id, eventId));
    if (!event) throw new UnrecoverableError(`webhook event ${eventId} not found`);
    if (event.processedAt) return { skipped: 'already processed' };

    let parsed;
    try {
      parsed = parseWebhook(event.payload);
    } catch (err) {
      const msg = err instanceof ZodError ? `invalid payload: ${err.message}` : String(err);
      await db.update(webhookEvents).set({ error: msg.slice(0, 2000) }).where(eq(webhookEvents.id, eventId));
      throw new UnrecoverableError(msg); // retrying will not fix a malformed payload
    }

    try {
      for (const msg of parsed.messages) {
        if (phoneNumberId && msg.phoneNumberId && msg.phoneNumberId !== phoneNumberId) {
          log.warn({ phoneNumberId: msg.phoneNumberId }, 'message for another phone number, skipped');
          continue;
        }

        const result = await processInboundMessage(db, msg);
        if (result.duplicate) {
          log.debug({ wamid: msg.wamid }, 'duplicate message ignored');
          continue;
        }
        const { message, conversation, contact } = result;
        log.info({ conversationId: conversation.id, type: message.type }, 'inbound message stored');

        // Agents are recognized by their WhatsApp number: their first message of the day
        // marks them online and their chats never enter the sales-bot flow.
        const staff = await recognizeStaffByPhone(db, contact.waId);

        if (message.mediaId) {
          await mediaQueue.add(
            'download',
            { messageId: message.id },
            { jobId: message.id, attempts: 5, backoff: { type: 'exponential', delay: 3000 }, removeOnComplete: 1000 },
          );
        }

        if (whatsapp && message.type !== 'reaction') {
          // Blue checks (+ "typing…" when the bot will answer). Not critical: never fail the job for it.
          whatsapp
            .markAsRead(msg.wamid, { typing: conversation.botActive && !staff })
            .catch((err: unknown) => log.warn({ err }, 'markAsRead failed'));
        }

        const { raw: _raw, ...publicMessage } = message;
        await publisher.emit(SOCKET_EVENTS.messageNew, { message: publicMessage, conversationId: conversation.id }, {
          userId: conversation.assignedTo,
        });
        await publisher.emit(
          SOCKET_EVENTS.conversationUpdated,
          { conversation, contact: { id: contact.id, waId: contact.waId, name: contact.name, profileName: contact.profileName } },
          { userId: conversation.assignedTo },
        );
        // An agent pressing "Aprobar / Rechazar" on an order notification: not a sales chat.
        const replyId = (message.payload as { replyId?: string | null } | null)?.replyId ?? null;
        if (approvals && replyId) {
          const outcome = await handleApprovalReply(approvals, { fromWaId: contact.waId, replyId, conversationId: conversation.id });
          if (outcome) {
            log.info({ ok: outcome.ok, message: outcome.message }, 'order review from WhatsApp');
            continue;
          }
        }

        // Staff: no sales bot, no campaign attribution. Coming online drains the queue.
        if (staff) {
          if (bot) {
            // Any message from an agent is a good moment to hand out chats waiting in the queue.
            const drained = await drainQueue(db).catch(() => []);
            for (const a of drained) {
              await publisher.emit(SOCKET_EVENTS.conversationAssigned, a, { userId: a.userId });
              await notifyAssignedAgent({ db, publisher, enqueueOutgoing: bot.enqueueOutgoing, webUrl: bot.webUrl }, a.conversationId, a.userId).catch(
                (e: unknown) => log.warn({ e }, 'agent WhatsApp alert failed'),
              );
            }
            const mine = drained.filter((a) => a.userId === staff.id).length;
            const body = staff.wasOffline
              ? mine
                ? `✅ Hola ${staff.name}, ya estás *en línea*. Te asigné ${mine} chat${mine === 1 ? '' : 's'} que estaba${mine === 1 ? '' : 'n'} en la fila.`
                : `✅ Hola ${staff.name}, ya estás *en línea*. Cuando un cliente pida un asesor te aviso por aquí.`
              : // already online: answer "¿hay clientes para mí?" with their status (rate-limited)
                await staffStatusReply(db, staff, conversation.id, { webUrl: bot.webUrl });
            if (body) await sendSystem({ db, publisher, enqueueOutgoing: bot.enqueueOutgoing }, conversation.id, { kind: 'text', body });
            log.info({ userId: staff.id, drained: drained.length, wasOffline: staff.wasOffline, replied: !!body }, 'agent message');
          }
          continue;
        }

        // Which ad brought them (Meta referral or a TikTok code in the text)
        if (msg.referral || message.body) {
          await attributeCampaign(db, contact.id, { text: message.body, referral: msg.referral }).catch((err: unknown) =>
            log.warn({ err }, 'campaign attribution failed'),
          );
        }

        if (conversation.botActive && bot) {
          try {
            const r = await runBot(bot, {
              conversationId: conversation.id,
              contactId: contact.id,
              type: message.type,
              body: message.body,
              payload: message.payload,
            });
            log.info({ conversationId: conversation.id, action: r.action, engine: r.engine }, 'bot handled message');
          } catch (err) {
            // A bot failure must not lose the customer: hand the chat to a human.
            log.error({ err, conversationId: conversation.id }, 'bot failed, handing off');
            const { assignedTo } = await handoffConversation(db, conversation.id, 'Error interno del bot').catch(() => ({
              assignedTo: null,
            }));
            if (assignedTo && bot) {
              await notifyAssignedAgent(
                { db, publisher, enqueueOutgoing: bot.enqueueOutgoing, webUrl: bot.webUrl },
                conversation.id,
                assignedTo,
              ).catch((e: unknown) => log.warn({ e }, 'agent WhatsApp alert failed'));
            }
          }
        }
        // bot inactive: unread_count was incremented and the assigned agent got conversation:updated
      }

      for (const status of parsed.statuses) {
        const row = await applyStatusUpdate(db, status);
        if (!row) {
          log.debug({ status: status.status }, 'status for unknown wamid ignored');
          continue;
        }
        if (status.error) {
          log.warn({ code: status.error.code, title: status.error.title, messageId: row.id }, 'message failed');
        }
        await publisher.emit(SOCKET_EVENTS.messageStatus, {
          messageId: row.id,
          conversationId: row.conversationId,
          status: row.status,
          errorCode: row.errorCode,
          errorTitle: row.errorTitle,
        });
      }

      for (const update of parsed.templateUpdates) {
        const row = await applyTemplateStatusUpdate(db, update);
        log.info({ name: update.name, status: update.status, known: !!row }, 'template status update');
      }

      if (parsed.ignored.length) log.debug({ fields: parsed.ignored }, 'ignored webhook fields');

      await db
        .update(webhookEvents)
        .set({ processedAt: new Date(), error: null })
        .where(eq(webhookEvents.id, eventId));
      return { messages: parsed.messages.length, statuses: parsed.statuses.length };
    } catch (err) {
      await db
        .update(webhookEvents)
        .set({ error: String(err).slice(0, 2000) })
        .where(eq(webhookEvents.id, eventId));
      throw err; // retried with backoff; inserts are idempotent
    }
  };
}
