import { z } from 'zod';

/**
 * Meta webhook payload schemas. Every object is "loose" (zod's equivalent of
 * `.passthrough()`): Meta adds fields without notice and we must not reject them.
 */

const MetaError = z.looseObject({
  code: z.number(),
  title: z.string().optional(),
  message: z.string().optional(),
  error_data: z.looseObject({ details: z.string().optional() }).optional(),
});

const Media = z.looseObject({
  id: z.string(),
  mime_type: z.string().optional(),
  sha256: z.string().optional(),
  caption: z.string().optional(),
  filename: z.string().optional(),
  voice: z.boolean().optional(),
  animated: z.boolean().optional(),
});

const Referral = z.looseObject({
  source_url: z.string().optional(),
  source_id: z.string().optional(),
  source_type: z.string().optional(),
  headline: z.string().optional(),
  body: z.string().optional(),
  media_type: z.string().optional(),
  image_url: z.string().optional(),
  video_url: z.string().optional(),
  thumbnail_url: z.string().optional(),
  ctwa_clid: z.string().optional(),
});

const Message = z.looseObject({
  from: z.string(),
  id: z.string(),
  timestamp: z.string(),
  type: z.string(),
  text: z.looseObject({ body: z.string() }).optional(),
  image: Media.optional(),
  audio: Media.optional(),
  video: Media.optional(),
  document: Media.optional(),
  sticker: Media.optional(),
  location: z
    .looseObject({
      latitude: z.number(),
      longitude: z.number(),
      name: z.string().optional(),
      address: z.string().optional(),
      url: z.string().optional(),
    })
    .optional(),
  contacts: z.array(z.unknown()).optional(),
  interactive: z
    .looseObject({
      type: z.string(),
      button_reply: z.looseObject({ id: z.string(), title: z.string() }).optional(),
      list_reply: z
        .looseObject({ id: z.string(), title: z.string(), description: z.string().optional() })
        .optional(),
    })
    .optional(),
  button: z.looseObject({ text: z.string(), payload: z.string().optional() }).optional(),
  reaction: z.looseObject({ message_id: z.string(), emoji: z.string().optional() }).optional(),
  context: z.looseObject({ from: z.string().optional(), id: z.string().optional() }).optional(),
  referral: Referral.optional(),
  errors: z.array(MetaError).optional(),
});

const Status = z.looseObject({
  id: z.string(),
  status: z.string(),
  timestamp: z.string(),
  recipient_id: z.string().optional(),
  errors: z.array(MetaError).optional(),
});

const Value = z.looseObject({
  messaging_product: z.string().optional(),
  metadata: z
    .looseObject({ display_phone_number: z.string().optional(), phone_number_id: z.string() })
    .optional(),
  contacts: z
    .array(z.looseObject({ wa_id: z.string(), profile: z.looseObject({ name: z.string().optional() }).optional() }))
    .optional(),
  messages: z.array(Message).optional(),
  statuses: z.array(Status).optional(),
  // message_template_status_update
  event: z.string().optional(),
  message_template_id: z.union([z.number(), z.string()]).optional(),
  message_template_name: z.string().optional(),
  message_template_language: z.string().optional(),
  reason: z.string().nullable().optional(),
});

export const WebhookPayloadSchema = z.looseObject({
  object: z.string(),
  entry: z.array(
    z.looseObject({
      id: z.string(),
      changes: z.array(z.looseObject({ field: z.string(), value: Value })),
    }),
  ),
});

export type WebhookPayload = z.infer<typeof WebhookPayloadSchema>;
type RawMessage = z.infer<typeof Message>;
type RawStatus = z.infer<typeof Status>;

// ---------------- normalized output ----------------

export const INBOUND_MESSAGE_TYPES = [
  'text', 'image', 'audio', 'video', 'document', 'sticker', 'location', 'contacts',
  'interactive', 'button', 'reaction', 'unsupported',
] as const;
export type InboundMessageType = (typeof INBOUND_MESSAGE_TYPES)[number];

export const MEDIA_TYPES = ['image', 'audio', 'video', 'document', 'sticker'] as const;
export type MediaType = (typeof MEDIA_TYPES)[number];
export const isMediaType = (t: string): t is MediaType => (MEDIA_TYPES as readonly string[]).includes(t);

export interface InboundMessage {
  wamid: string;
  /** sender wa_id (E.164 without '+') */
  from: string;
  profileName: string | null;
  phoneNumberId: string | null;
  timestamp: Date;
  type: InboundMessageType;
  body: string | null;
  payload: Record<string, unknown> | null;
  media: { id: string; mime: string | null; sha256: string | null; filename: string | null } | null;
  replyToWamid: string | null;
  referral: Record<string, unknown> | null;
  raw: RawMessage;
}

export type DeliveryStatus = 'sent' | 'delivered' | 'read' | 'failed';

export interface StatusUpdate {
  wamid: string;
  status: DeliveryStatus;
  timestamp: Date;
  recipientId: string | null;
  error: { code: number; title: string } | null;
  raw: RawStatus;
}

export interface TemplateStatusUpdate {
  metaId: string;
  name: string | null;
  language: string | null;
  status: 'APPROVED' | 'PENDING' | 'REJECTED' | 'PAUSED' | 'DISABLED';
  reason: string | null;
}

export interface ParsedWebhook {
  messages: InboundMessage[];
  statuses: StatusUpdate[];
  templateUpdates: TemplateStatusUpdate[];
  /** change fields we received but do not handle (logged, not an error) */
  ignored: string[];
}

const toDate = (unixSeconds: string) => new Date(Number(unixSeconds) * 1000);

function errorTitle(e: z.infer<typeof MetaError>): string {
  return e.error_data?.details ?? e.title ?? e.message ?? `Error ${e.code}`;
}

function normalizeMessage(m: RawMessage, profileName: string | null, phoneNumberId: string | null): InboundMessage {
  const base = {
    wamid: m.id,
    from: m.from,
    profileName,
    phoneNumberId,
    timestamp: toDate(m.timestamp),
    replyToWamid: m.context?.id ?? null,
    referral: (m.referral as Record<string, unknown> | undefined) ?? null,
    raw: m,
    media: null,
    payload: null,
    body: null,
  } satisfies Partial<InboundMessage>;

  if (isMediaType(m.type) && m[m.type]) {
    const media = m[m.type]!;
    return {
      ...base,
      type: m.type,
      body: media.caption ?? null,
      media: {
        id: media.id,
        mime: media.mime_type ?? null,
        sha256: media.sha256 ?? null,
        filename: media.filename ?? null,
      },
      payload: m.type === 'audio' && media.voice != null ? { voice: media.voice } : null,
    };
  }

  switch (m.type) {
    case 'text':
      return { ...base, type: 'text', body: m.text?.body ?? '' };
    case 'location':
      return {
        ...base,
        type: 'location',
        body: m.location?.name ?? m.location?.address ?? null,
        payload: (m.location as Record<string, unknown>) ?? null,
      };
    case 'contacts':
      return { ...base, type: 'contacts', payload: { contacts: m.contacts ?? [] } };
    case 'interactive': {
      const reply = m.interactive?.button_reply ?? m.interactive?.list_reply;
      return {
        ...base,
        type: 'interactive',
        body: reply?.title ?? null,
        payload: { interactiveType: m.interactive?.type, replyId: reply?.id ?? null, ...(m.interactive ?? {}) },
      };
    }
    case 'button':
      return {
        ...base,
        type: 'button',
        body: m.button?.text ?? null,
        payload: { replyId: m.button?.payload ?? null },
      };
    case 'reaction':
      return {
        ...base,
        type: 'reaction',
        body: m.reaction?.emoji ?? null,
        payload: { messageId: m.reaction?.message_id, emoji: m.reaction?.emoji ?? null },
        replyToWamid: m.reaction?.message_id ?? base.replyToWamid,
      };
    default:
      return {
        ...base,
        type: 'unsupported',
        payload: { originalType: m.type, errors: m.errors ?? [] },
      };
  }
}

const DELIVERY_STATUSES: readonly string[] = ['sent', 'delivered', 'read', 'failed'];

const TEMPLATE_EVENT_MAP: Record<string, TemplateStatusUpdate['status']> = {
  APPROVED: 'APPROVED',
  REINSTATED: 'APPROVED',
  PENDING: 'PENDING',
  IN_APPEAL: 'PENDING',
  REJECTED: 'REJECTED',
  PAUSED: 'PAUSED',
  FLAGGED: 'PAUSED',
  DISABLED: 'DISABLED',
  PENDING_DELETION: 'DISABLED',
  DELETED: 'DISABLED',
};

/** Validates a webhook body and splits it into messages, statuses and template updates. */
export function parseWebhook(body: unknown): ParsedWebhook {
  const payload = WebhookPayloadSchema.parse(body);
  const out: ParsedWebhook = { messages: [], statuses: [], templateUpdates: [], ignored: [] };

  for (const entry of payload.entry) {
    for (const change of entry.changes) {
      const v = change.value;

      if (change.field === 'messages') {
        const phoneNumberId = v.metadata?.phone_number_id ?? null;
        const names = new Map((v.contacts ?? []).map((c) => [c.wa_id, c.profile?.name ?? null]));
        for (const m of v.messages ?? []) {
          out.messages.push(normalizeMessage(m, names.get(m.from) ?? null, phoneNumberId));
        }
        for (const s of v.statuses ?? []) {
          if (!DELIVERY_STATUSES.includes(s.status)) continue; // e.g. "deleted"
          const err = s.errors?.[0];
          out.statuses.push({
            wamid: s.id,
            status: s.status as DeliveryStatus,
            timestamp: toDate(s.timestamp),
            recipientId: s.recipient_id ?? null,
            error: err ? { code: err.code, title: errorTitle(err) } : null,
            raw: s,
          });
        }
      } else if (change.field === 'message_template_status_update') {
        const status = v.event ? TEMPLATE_EVENT_MAP[v.event] : undefined;
        if (status && v.message_template_id != null) {
          out.templateUpdates.push({
            metaId: String(v.message_template_id),
            name: v.message_template_name ?? null,
            language: v.message_template_language ?? null,
            status,
            reason: v.reason && v.reason !== 'NONE' ? v.reason : null,
          });
        } else {
          out.ignored.push(`${change.field}:${v.event ?? 'unknown'}`);
        }
      } else {
        out.ignored.push(change.field);
      }
    }
  }
  return out;
}
