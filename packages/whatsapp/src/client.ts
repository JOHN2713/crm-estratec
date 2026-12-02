/**
 * Typed client for the WhatsApp Cloud API. Every call to Meta goes through here
 * (single place for API version, auth, error mapping and retry classification).
 */
import { buildMessageRequest, type OutgoingContent } from './outgoing';
import { buildTemplateCreateRequest, type NewTemplateInput } from './template-create';

export interface WhatsAppConfig {
  graphApiVersion: string;
  accessToken: string;
  phoneNumberId: string;
  businessAccountId: string;
}

/** Meta error codes worth retrying with backoff. */
const TRANSIENT_CODES = new Set([
  1, // unknown / temporary
  2, // service temporarily unavailable
  4, // app-level rate limit
  80007, // WABA rate limit
  130429, // throughput rate limit
  131000, // generic "something went wrong"
  131016, // service unavailable
  131056, // too many messages to the same user (retry slower)
]);

export type MetaErrorKind =
  | 'window_closed' // 131047
  | 'undeliverable' // 131026
  | 'rate_limited' // 130429 / 80007 / 4 / 429
  | 'pair_rate_limited' // 131056
  | 'auth' // 190
  | 'template' // 132xxx
  | 'other';

export class WhatsAppApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: number | null,
    readonly title: string,
    readonly subcode: number | null = null,
  ) {
    super(`WhatsApp API error ${code ?? httpStatus}: ${title}`);
    this.name = 'WhatsAppApiError';
  }

  get transient(): boolean {
    return this.httpStatus === 429 || this.httpStatus >= 500 || (this.code != null && TRANSIENT_CODES.has(this.code));
  }

  get kind(): MetaErrorKind {
    return classifyMetaError(this.code, this.httpStatus);
  }

  /** 190: token invalid/expired — needs a human. */
  get isAuthError(): boolean {
    return this.code === 190;
  }
}

export function classifyMetaError(code: number | null, httpStatus = 400): MetaErrorKind {
  if (code === 131047) return 'window_closed';
  if (code === 131026) return 'undeliverable';
  if (code === 131056) return 'pair_rate_limited';
  if (code === 130429 || code === 80007 || code === 4 || httpStatus === 429) return 'rate_limited';
  if (code === 190) return 'auth';
  if (code != null && code >= 132000 && code < 133000) return 'template';
  return 'other';
}

type MetaErrorBody = {
  error?: {
    code?: number;
    error_subcode?: number;
    message?: string;
    error_user_title?: string;
    error_user_msg?: string;
    error_data?: { details?: string };
  };
};

export interface MediaInfo {
  url: string;
  mime_type: string;
  sha256: string;
  file_size: number;
  id: string;
}

export interface SendResult {
  wamid: string;
  waId: string | null;
}

export interface MetaTemplate {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  components: unknown[];
  rejected_reason?: string;
  parameter_format?: 'POSITIONAL' | 'NAMED';
}

export class WhatsAppClient {
  constructor(
    private readonly cfg: WhatsAppConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private url(path: string) {
    if (/^https:\/\//.test(path)) return path; // paging "next" urls
    return `https://graph.facebook.com/${this.cfg.graphApiVersion}/${path.replace(/^\//, '')}`;
  }

  private async toError(res: Response): Promise<WhatsAppApiError> {
    let body: MetaErrorBody = {};
    try {
      body = (await res.json()) as MetaErrorBody;
    } catch {
      /* non-JSON error body */
    }
    const e = body.error;
    const title = e?.error_data?.details ?? e?.error_user_msg ?? e?.error_user_title ?? e?.message ?? res.statusText;
    return new WhatsAppApiError(res.status, e?.code ?? null, title, e?.error_subcode ?? null);
  }

  async request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const isForm = body instanceof FormData;
    const res = await this.fetchImpl(this.url(path), {
      method,
      headers: {
        Authorization: `Bearer ${this.cfg.accessToken}`,
        ...(body !== undefined && !isForm && { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
    if (!res.ok) throw await this.toError(res);
    return (await res.json()) as T;
  }

  // ---------------- sending ----------------

  /** Sends any outgoing content. `mediaId` is required for media uploaded from storage. */
  async send(
    to: string,
    content: OutgoingContent,
    opts: { replyToWamid?: string | null; mediaId?: string } = {},
  ): Promise<SendResult> {
    const res = await this.request<{ messages?: { id: string }[]; contacts?: { wa_id?: string }[] }>(
      'POST',
      `${this.cfg.phoneNumberId}/messages`,
      buildMessageRequest(to, content, opts),
    );
    const wamid = res.messages?.[0]?.id;
    if (!wamid) throw new WhatsAppApiError(200, null, 'Meta did not return a message id');
    return { wamid, waId: res.contacts?.[0]?.wa_id ?? null };
  }

  sendText(to: string, body: string, opts: { replyToWamid?: string } = {}) {
    return this.send(to, { kind: 'text', body }, opts);
  }

  sendTemplate(to: string, t: Omit<Extract<OutgoingContent, { kind: 'template' }>, 'kind'>) {
    return this.send(to, { kind: 'template', ...t });
  }

  sendInteractiveButtons(to: string, body: string, buttons: { id: string; title: string }[]) {
    return this.send(to, { kind: 'buttons', body, buttons });
  }

  sendInteractiveList(
    to: string,
    l: Omit<Extract<OutgoingContent, { kind: 'list' }>, 'kind'>,
  ) {
    return this.send(to, { kind: 'list', ...l });
  }

  sendReaction(to: string, messageWamid: string, emoji: string) {
    return this.send(to, { kind: 'reaction', messageWamid, emoji });
  }

  /** Uploads a file to Meta and returns its media id (valid ~30 days). */
  async uploadMedia(data: Buffer, mime: string, filename = 'file'): Promise<string> {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mime);
    form.append('file', new Blob([new Uint8Array(data)], { type: mime }), filename);
    const res = await this.request<{ id: string }>('POST', `${this.cfg.phoneNumberId}/media`, form);
    return res.id;
  }

  /** Uploads (if needed) and sends a media file. */
  async sendMedia(
    to: string,
    content: Extract<OutgoingContent, { kind: 'media' }>,
    file?: { data: Buffer; mime: string; filename?: string },
    opts: { replyToWamid?: string | null } = {},
  ) {
    const mediaId = file ? await this.uploadMedia(file.data, file.mime, file.filename) : undefined;
    return this.send(to, content, { ...opts, mediaId });
  }

  /** Marks an inbound message as read (blue checks). Optionally shows the typing indicator. */
  markAsRead(wamid: string, opts: { typing?: boolean } = {}) {
    return this.request<{ success: boolean }>('POST', `${this.cfg.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: wamid,
      ...(opts.typing && { typing_indicator: { type: 'text' } }),
    });
  }

  // ---------------- media ----------------

  /** Returns the short-lived download URL for a media id. Never log the URL. */
  getMediaInfo(mediaId: string) {
    return this.request<MediaInfo>('GET', mediaId);
  }

  /** Downloads the binary behind a media URL (requires the bearer token). */
  async downloadMedia(url: string): Promise<Buffer> {
    const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.cfg.accessToken}` } });
    if (!res.ok) throw await this.toError(res);
    return Buffer.from(await res.arrayBuffer());
  }

  // ---------------- templates & account ----------------

  /** All templates of the WABA (follows pagination). */
  async listTemplates(): Promise<MetaTemplate[]> {
    const out: MetaTemplate[] = [];
    let next: string | undefined =
      `${this.cfg.businessAccountId}/message_templates?fields=id,name,language,status,category,components,rejected_reason,parameter_format&limit=100`;
    while (next) {
      const page: { data: MetaTemplate[]; paging?: { next?: string } } = await this.request('GET', next);
      out.push(...page.data);
      next = page.paging?.next;
    }
    return out;
  }

  /** Submits a new template for Meta's review. It starts as PENDING. */
  createTemplate(input: NewTemplateInput) {
    return this.request<{ id: string; status: string; category: string }>(
      'POST',
      `${this.cfg.businessAccountId}/message_templates`,
      buildTemplateCreateRequest(input),
    );
  }

  /** Phone number health (used by the admin "connection status"). */
  getPhoneNumber() {
    return this.request<{
      id: string;
      display_phone_number: string;
      verified_name: string;
      quality_rating: string;
      messaging_limit_tier?: string;
    }>('GET', `${this.cfg.phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating,messaging_limit_tier`);
  }
}
