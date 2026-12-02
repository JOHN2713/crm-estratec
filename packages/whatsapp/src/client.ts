/**
 * Typed client for the WhatsApp Cloud API. Every call to Meta goes through here
 * (single place for API version, auth, error mapping and retry classification).
 * Phase 1: markAsRead + media download. Sending arrives in Phase 2.
 */

export interface WhatsAppConfig {
  graphApiVersion: string;
  accessToken: string;
  phoneNumberId: string;
  businessAccountId: string;
}

/** Meta error codes that are worth retrying with backoff. */
const TRANSIENT_CODES = new Set([
  1, // unknown / temporary
  2, // service temporarily unavailable
  4, // app-level rate limit
  80007, // WABA rate limit
  130429, // throughput rate limit
  131056, // too many messages to the same user (retry slower)
]);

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
    return (
      this.httpStatus === 429 ||
      this.httpStatus >= 500 ||
      (this.code != null && TRANSIENT_CODES.has(this.code))
    );
  }

  /** 190: token invalid/expired — needs a human. */
  get isAuthError(): boolean {
    return this.code === 190;
  }
}

type MetaErrorBody = {
  error?: { code?: number; error_subcode?: number; message?: string; error_user_title?: string; error_data?: { details?: string } };
};

export interface MediaInfo {
  url: string;
  mime_type: string;
  sha256: string;
  file_size: number;
  id: string;
}

export class WhatsAppClient {
  constructor(
    private readonly cfg: WhatsAppConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private url(path: string) {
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
    const title = e?.error_data?.details ?? e?.error_user_title ?? e?.message ?? res.statusText;
    return new WhatsAppApiError(res.status, e?.code ?? null, title, e?.error_subcode ?? null);
  }

  async request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(this.url(path), {
      method,
      headers: {
        Authorization: `Bearer ${this.cfg.accessToken}`,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw await this.toError(res);
    return (await res.json()) as T;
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
}
