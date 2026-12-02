import { createHmac, timingSafeEqual } from 'node:crypto';

/** Validates `X-Hub-Signature-256` against the raw request body (constant-time). */
export function verifyWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader?.startsWith('sha256=')) return false;
  const expected = Buffer.from(signWebhookBody(rawBody, appSecret));
  const received = Buffer.from(signatureHeader);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/** Computes the header value Meta would send. Used by tests and local replay tools. */
export function signWebhookBody(rawBody: Buffer | string, appSecret: string): string {
  return 'sha256=' + createHmac('sha256', appSecret).update(rawBody).digest('hex');
}
