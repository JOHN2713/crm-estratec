import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { signWebhookBody, verifyWebhookSignature } from './signature';
import { parseWebhook } from './webhook';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../fixtures/webhooks/${name}`, import.meta.url), 'utf8'));

describe('parseWebhook', () => {
  it('parses a text message with profile name and phone number id', () => {
    const { messages, statuses } = parseWebhook(fixture('text.json'));
    expect(statuses).toHaveLength(0);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      wamid: 'wamid.TEXT001',
      from: '593987000111',
      profileName: 'María Pérez',
      phoneNumberId: '100000000000001',
      type: 'text',
      body: 'Hola, quiero información del producto',
      media: null,
      referral: null,
    });
    expect(messages[0]!.timestamp.toISOString()).toBe(new Date(1764700000 * 1000).toISOString());
  });

  it('parses an image with caption and media metadata', () => {
    const [m] = parseWebhook(fixture('image.json')).messages;
    expect(m).toMatchObject({
      type: 'image',
      body: 'Este modelo',
      media: { id: '900000000000001', mime: 'image/jpeg', sha256: 'abc123' },
    });
  });

  it('parses a voice note as audio media', () => {
    const [m] = parseWebhook(fixture('audio.json')).messages;
    expect(m).toMatchObject({ type: 'audio', body: null, media: { id: '900000000000002' }, payload: { voice: true } });
  });

  it('parses an interactive button reply with its id and context', () => {
    const [m] = parseWebhook(fixture('interactive-button.json')).messages;
    expect(m).toMatchObject({
      type: 'interactive',
      body: 'Ver productos',
      replyToWamid: 'wamid.OUT_MENU',
      payload: { interactiveType: 'button_reply', replyId: 'menu_products' },
    });
  });

  it('keeps the Click-to-WhatsApp referral', () => {
    const [m] = parseWebhook(fixture('referral-ctwa.json')).messages;
    expect(m!.referral).toMatchObject({ source_type: 'ad', source_id: '120200000000000', ctwa_clid: 'ARAkLmn0pQ' });
  });

  it('maps unknown types to unsupported and tolerates unknown fields', () => {
    const [m] = parseWebhook(fixture('unknown-type.json')).messages;
    expect(m!.type).toBe('unsupported');
    expect(m!.raw).toHaveProperty('future_field'); // passthrough kept it
  });

  it('parses a failed status with a readable error', () => {
    const { statuses, messages } = parseWebhook(fixture('status-failed.json'));
    expect(messages).toHaveLength(0);
    expect(statuses[0]).toMatchObject({
      wamid: 'wamid.OUT002',
      status: 'failed',
      error: { code: 131047 },
    });
    expect(statuses[0]!.error!.title).toMatch(/24 hours/);
  });

  it('parses template status updates', () => {
    const { templateUpdates } = parseWebhook(fixture('template-status-approved.json'));
    expect(templateUpdates).toEqual([
      { metaId: '1234567890', name: 'confirmacion_pedido', language: 'es', status: 'APPROVED', reason: null },
    ]);
  });

  it('ignores fields it does not handle instead of failing', () => {
    const out = parseWebhook({
      object: 'whatsapp_business_account',
      entry: [{ id: '1', changes: [{ field: 'account_update', value: { event: 'VERIFIED_ACCOUNT' } }] }],
    });
    expect(out.ignored).toEqual(['account_update']);
  });

  it('rejects payloads that are not webhook-shaped', () => {
    expect(() => parseWebhook({ hello: 'world' })).toThrow();
  });
});

describe('verifyWebhookSignature', () => {
  const secret = 'test-app-secret';
  const body = Buffer.from(JSON.stringify(fixture('text.json')));

  it('accepts the signature Meta would send', () => {
    expect(verifyWebhookSignature(body, signWebhookBody(body, secret), secret)).toBe(true);
  });

  it('rejects a wrong secret, a tampered body, or a missing header', () => {
    expect(verifyWebhookSignature(body, signWebhookBody(body, 'other'), secret)).toBe(false);
    expect(verifyWebhookSignature(Buffer.concat([body, Buffer.from(' ')]), signWebhookBody(body, secret), secret)).toBe(false);
    expect(verifyWebhookSignature(body, undefined, secret)).toBe(false);
    expect(verifyWebhookSignature(body, 'sha256=short', secret)).toBe(false);
  });
});
