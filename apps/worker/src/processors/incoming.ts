import { UnrecoverableError, type Job, type Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { ZodError } from 'zod';
import { applyStatusUpdate, applyTemplateStatusUpdate, processInboundMessage } from '@crm/core';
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
}

export function createIncomingProcessor(deps: IncomingDeps) {
  const { db, log, publisher, mediaQueue, whatsapp, phoneNumberId } = deps;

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

        if (message.mediaId) {
          await mediaQueue.add(
            'download',
            { messageId: message.id },
            { jobId: message.id, attempts: 5, backoff: { type: 'exponential', delay: 3000 }, removeOnComplete: 1000 },
          );
        }

        if (whatsapp && message.type !== 'reaction') {
          // Blue checks for the customer. Not critical: never fail the job for it.
          whatsapp.markAsRead(msg.wamid).catch((err: unknown) => log.warn({ err }, 'markAsRead failed'));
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
        // Phase 3: if conversation.botActive → BotEngine.handle(); else notify assigned agent.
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
