import type { Redis } from 'ioredis';
import { REALTIME_CHANNEL, SOCKET_ROOMS, type RealtimeEnvelope, type SocketEvent } from '@crm/shared';

/** Publishes Socket.IO events through Redis; the API process emits them to clients. */
export function createPublisher(redis: Redis) {
  return {
    emit(event: SocketEvent, data: unknown, opts: { userId?: string | null } = {}) {
      const rooms: string[] = [SOCKET_ROOMS.inbox];
      if (opts.userId) rooms.push(SOCKET_ROOMS.user(opts.userId));
      const envelope: RealtimeEnvelope = { rooms, event, data };
      return redis.publish(REALTIME_CHANNEL, JSON.stringify(envelope));
    },
  };
}

export type Publisher = ReturnType<typeof createPublisher>;
