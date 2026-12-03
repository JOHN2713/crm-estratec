/**
 * What the CRM wants to send, independent of Meta's wire format.
 * Stored as-is in messages.payload so the outgoing worker can (re)build the request.
 */

export type OutgoingMediaType = 'image' | 'audio' | 'video' | 'document' | 'sticker';

export type TemplateParameter =
  | {
      type: 'text';
      text: string;
      /** only for templates created with named parameters ({{name}}) */
      parameter_name?: string;
    }
  /** quick-reply button: the payload comes back in the webhook when the button is pressed */
  | { type: 'payload'; payload: string };

export interface TemplateComponentParams {
  type: 'header' | 'body' | 'button';
  sub_type?: 'quick_reply' | 'url';
  /** button position, as a string ("0", "1"…) like Meta's examples */
  index?: string;
  parameters: TemplateParameter[];
}

export type OutgoingContent =
  | { kind: 'text'; body: string; previewUrl?: boolean }
  | {
      kind: 'media';
      mediaType: OutgoingMediaType;
      /** file in our StorageDriver (uploaded by an agent) */
      storageKey?: string;
      /** or a public https link */
      link?: string;
      mime?: string;
      caption?: string;
      filename?: string;
    }
  | { kind: 'template'; name: string; language: string; components: TemplateComponentParams[] }
  | { kind: 'buttons'; body: string; buttons: { id: string; title: string }[]; header?: string; footer?: string }
  | {
      kind: 'list';
      body: string;
      buttonText: string;
      sections: { title: string; rows: { id: string; title: string; description?: string }[] }[];
      header?: string;
      footer?: string;
    }
  | { kind: 'reaction'; messageWamid: string; emoji: string };

/** DB `messages.type` for a given outgoing content. */
export function messageTypeFor(c: OutgoingContent) {
  switch (c.kind) {
    case 'text':
      return 'text' as const;
    case 'media':
      return c.mediaType;
    case 'template':
      return 'template' as const;
    case 'buttons':
    case 'list':
      return 'interactive' as const;
    case 'reaction':
      return 'reaction' as const;
  }
}

export const LIMITS = {
  textBody: 4096,
  caption: 1024,
  buttons: 3,
  buttonTitle: 20,
  listRows: 10,
  listRowTitle: 24,
} as const;

/**
 * Builds the JSON body for POST /{PHONE_NUMBER_ID}/messages.
 * `mediaId` must be provided for media sent from storage (uploaded beforehand).
 */
export function buildMessageRequest(
  to: string,
  content: OutgoingContent,
  opts: { replyToWamid?: string | null; mediaId?: string } = {},
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    ...(opts.replyToWamid && content.kind !== 'reaction' && { context: { message_id: opts.replyToWamid } }),
  };

  switch (content.kind) {
    case 'text':
      return { ...base, type: 'text', text: { body: content.body, preview_url: content.previewUrl ?? true } };

    case 'media': {
      const ref = opts.mediaId ? { id: opts.mediaId } : content.link ? { link: content.link } : null;
      if (!ref) throw new Error('media message needs an uploaded media id or a link');
      const media: Record<string, unknown> = { ...ref };
      // audio and sticker do not accept captions
      if (content.caption && ['image', 'video', 'document'].includes(content.mediaType)) media.caption = content.caption;
      if (content.mediaType === 'document' && content.filename) media.filename = content.filename;
      return { ...base, type: content.mediaType, [content.mediaType]: media };
    }

    case 'template':
      return {
        ...base,
        type: 'template',
        template: {
          name: content.name,
          language: { code: content.language },
          ...(content.components.length && { components: content.components }),
        },
      };

    case 'buttons':
      if (content.buttons.length < 1 || content.buttons.length > LIMITS.buttons) {
        throw new Error(`interactive buttons need 1-${LIMITS.buttons} buttons`);
      }
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'button',
          ...(content.header && { header: { type: 'text', text: content.header } }),
          body: { text: content.body },
          ...(content.footer && { footer: { text: content.footer } }),
          action: {
            buttons: content.buttons.map((b) => ({
              type: 'reply',
              reply: { id: b.id, title: b.title.slice(0, LIMITS.buttonTitle) },
            })),
          },
        },
      };

    case 'list':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'list',
          ...(content.header && { header: { type: 'text', text: content.header } }),
          body: { text: content.body },
          ...(content.footer && { footer: { text: content.footer } }),
          action: { button: content.buttonText, sections: content.sections },
        },
      };

    case 'reaction':
      return { ...base, type: 'reaction', reaction: { message_id: content.messageWamid, emoji: content.emoji } };
  }
}
