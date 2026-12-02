export const QUEUES = {
  incoming: 'incoming',
  outgoing: 'outgoing',
  media: 'download-media',
  templates: 'sync-templates',
  maintenance: 'maintenance',
} as const;

export const SOCKET_EVENTS = {
  messageNew: 'message:new',
  messageStatus: 'message:status',
  /** message content changed after creation (e.g. media finished downloading) */
  messageUpdated: 'message:updated',
  conversationUpdated: 'conversation:updated',
  conversationAssigned: 'conversation:assigned',
  /** admin-facing alerts (e.g. Meta token expired) */
  systemAlert: 'system:alert',
} as const;

/** Default BullMQ options for the outgoing queue (used by API and worker). */
export const OUTGOING_JOB_OPTIONS = {
  attempts: 6,
  backoff: { type: 'meta' },
  removeOnComplete: 1000,
  removeOnFail: 5000,
} as const;

export type SocketEvent = (typeof SOCKET_EVENTS)[keyof typeof SOCKET_EVENTS];

export const SOCKET_ROOMS = {
  inbox: 'inbox',
  user: (id: string) => `user:${id}`,
} as const;

/** Redis pub/sub channel the worker uses to ask the API to emit Socket.IO events. */
export const REALTIME_CHANNEL = 'crm:realtime';

export interface RealtimeEnvelope {
  rooms: string[];
  event: SocketEvent;
  data: unknown;
}

/** 24h customer service window in ms. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Message status precedence: statuses never go backwards. */
export const MESSAGE_STATUS_RANK = {
  received: 0,
  pending: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 4,
} as const;

export type MessageStatus = keyof typeof MESSAGE_STATUS_RANK;

export const WEBHOOK_EVENTS_RETENTION_DAYS = 30;
