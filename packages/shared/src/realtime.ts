import { REALTIME_CHANNEL, SOCKET_ROOMS, type RealtimeEnvelope, type SocketEvent } from './constants';

/** Anything with Redis' publish (ioredis client). Kept structural so shared has no redis dependency. */
export interface PublishClient {
  publish(channel: string, message: string): Promise<number>;
}

/**
 * Publishes Socket.IO events through Redis; the API process fans them out to clients.
 * Used by both the worker and the API so every emit follows the same path.
 */
export function createPublisher(redis: PublishClient) {
  return {
    emit(event: SocketEvent, data: unknown, opts: { userId?: string | null; inbox?: boolean } = {}) {
      const rooms: string[] = [];
      if (opts.inbox !== false) rooms.push(SOCKET_ROOMS.inbox);
      if (opts.userId) rooms.push(SOCKET_ROOMS.user(opts.userId));
      const envelope: RealtimeEnvelope = { rooms, event, data };
      return redis.publish(REALTIME_CHANNEL, JSON.stringify(envelope));
    },
  };
}

export type Publisher = ReturnType<typeof createPublisher>;
