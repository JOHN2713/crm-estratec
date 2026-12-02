import { UnrecoverableError, type Job } from 'bullmq';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import {
  markOutboundAccepted,
  markOutboundFailed,
  setWhatsAppHealth,
  type StorageDriver,
} from '@crm/core';
import { contacts, messages, type Db } from '@crm/db';
import { SOCKET_EVENTS, type Publisher } from '@crm/shared';
import { WhatsAppApiError, type OutgoingContent, type WhatsAppClient } from '@crm/whatsapp';

export interface OutgoingDeps {
  db: Db;
  log: Logger;
  publisher: Publisher;
  storage: StorageDriver;
  whatsapp: WhatsAppClient | null;
}

/**
 * Retry delays: exponential for transient errors, much slower for 131056
 * (too many messages to the same user in a short time).
 */
export function outgoingBackoff(attemptsMade: number, _type?: string, err?: Error): number {
  if (err instanceof WhatsAppApiError && err.code === 131056) return 30_000 * attemptsMade;
  return Math.min(2_000 * 2 ** (attemptsMade - 1), 5 * 60_000);
}

export function createOutgoingProcessor({ db, log, publisher, storage, whatsapp }: OutgoingDeps) {
  let unhealthy = false;

  const emitStatus = (row: typeof messages.$inferSelect) =>
    publisher.emit(SOCKET_EVENTS.messageStatus, {
      messageId: row.id,
      conversationId: row.conversationId,
      status: row.status,
      errorCode: row.errorCode,
      errorTitle: row.errorTitle,
    });

  const fail = async (messageId: string, code: number | null, title: string) => {
    const row = await markOutboundFailed(db, messageId, { code, title });
    if (row) await emitStatus(row);
  };

  return async (job: Job<{ messageId: string }>) => {
    const { messageId } = job.data;
    const [row] = await db
      .select({ message: messages, waId: contacts.waId })
      .from(messages)
      .innerJoin(contacts, eq(contacts.id, messages.contactId))
      .where(eq(messages.id, messageId));
    if (!row) throw new UnrecoverableError('message not found');
    const { message, waId } = row;

    // Idempotent: a retried job never sends twice once Meta accepted it.
    if (message.status !== 'pending') return { skipped: message.status };

    if (!whatsapp) {
      await fail(messageId, null, 'WhatsApp no está configurado en el servidor');
      throw new UnrecoverableError('WhatsApp is not configured');
    }

    const content = message.payload as OutgoingContent;
    try {
      let result;
      if (content.kind === 'media' && content.storageKey) {
        const data = await storage.read(content.storageKey);
        if (!data) {
          await fail(messageId, null, 'No se encontró el archivo a enviar');
          throw new UnrecoverableError('upload missing from storage');
        }
        result = await whatsapp.sendMedia(
          waId,
          content,
          { data, mime: content.mime ?? 'application/octet-stream', filename: content.filename },
          { replyToWamid: message.replyToWamid },
        );
      } else {
        result = await whatsapp.send(waId, content, { replyToWamid: message.replyToWamid });
      }

      const updated = await markOutboundAccepted(db, messageId, result.wamid);
      if (updated) await emitStatus(updated);
      if (unhealthy) {
        unhealthy = false;
        await setWhatsAppHealth(db, { ok: true, code: null, title: null });
      }
      log.info({ messageId, type: message.type }, 'outbound message accepted by Meta');
      return { wamid: result.wamid };
    } catch (err) {
      if (err instanceof UnrecoverableError) throw err;

      if (err instanceof WhatsAppApiError) {
        if (err.isAuthError) {
          log.fatal({ code: err.code }, 'WhatsApp token invalid or expired — admin action required');
          unhealthy = true;
          await setWhatsAppHealth(db, { ok: false, code: err.code, title: err.title });
          await publisher.emit(SOCKET_EVENTS.systemAlert, { kind: 'whatsapp_auth', title: err.title });
        }

        const lastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        if (err.transient && !lastAttempt) {
          log.warn({ messageId, code: err.code, attempt: job.attemptsMade + 1 }, 'transient send error, retrying');
          throw err;
        }

        log.warn({ messageId, code: err.code, kind: err.kind }, 'outbound message failed');
        await fail(messageId, err.code, err.title);
        throw new UnrecoverableError(err.message);
      }

      // network errors etc: retry, and mark failed on the last attempt
      if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
        await fail(messageId, null, 'No se pudo conectar con WhatsApp');
      }
      throw err;
    }
  };
}
