import { createHash } from 'node:crypto';
import { UnrecoverableError, type Job } from 'bullmq';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { mediaKey, type StorageDriver } from '@crm/core';
import { messages, type Db } from '@crm/db';
import { SOCKET_EVENTS } from '@crm/shared';
import { WhatsAppApiError, type WhatsAppClient } from '@crm/whatsapp';
import type { Publisher } from '../realtime';

export interface MediaDeps {
  db: Db;
  log: Logger;
  publisher: Publisher;
  storage: StorageDriver;
  whatsapp: WhatsAppClient | null;
}

export function createMediaProcessor({ db, log, publisher, storage, whatsapp }: MediaDeps) {
  return async (job: Job<{ messageId: string }>) => {
    if (!whatsapp) throw new UnrecoverableError('WhatsApp is not configured');

    const [msg] = await db.select().from(messages).where(eq(messages.id, job.data.messageId));
    if (!msg) throw new UnrecoverableError('message not found');
    if (msg.mediaPath) return { skipped: 'already downloaded' };
    if (!msg.mediaId || !msg.wamid) throw new UnrecoverableError('message has no media');

    try {
      // The URL expires within minutes: fetch info and download back to back. Never log it.
      const info = await whatsapp.getMediaInfo(msg.mediaId);
      const data = await whatsapp.downloadMedia(info.url);

      const sha256 = createHash('sha256').update(data).digest('hex');
      const mime = info.mime_type ?? msg.mediaMime ?? 'application/octet-stream';
      const key = mediaKey(msg.wamid, mime, msg.createdAt);
      await storage.put(key, data, mime);

      const [updated] = await db
        .update(messages)
        .set({ mediaPath: key, mediaMime: mime, mediaSha256: sha256 })
        .where(eq(messages.id, msg.id))
        .returning({ id: messages.id, conversationId: messages.conversationId, mediaMime: messages.mediaMime });

      log.info({ messageId: msg.id, bytes: data.length, mime }, 'media stored');
      await publisher.emit(SOCKET_EVENTS.messageUpdated, { ...updated, hasMedia: true });
      return { key };
    } catch (err) {
      if (err instanceof WhatsAppApiError && !err.transient) {
        if (err.isAuthError) log.fatal({ code: err.code }, 'WhatsApp token invalid or expired');
        throw new UnrecoverableError(err.message);
      }
      throw err;
    }
  };
}
