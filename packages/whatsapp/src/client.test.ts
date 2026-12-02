import { describe, expect, it, vi } from 'vitest';
import { classifyMetaError, WhatsAppApiError, WhatsAppClient } from './client';
import { buildMessageRequest } from './outgoing';

const cfg = { graphApiVersion: 'v26.0', accessToken: 'TEST_TOKEN', phoneNumberId: '123', businessAccountId: '456' };

function fakeFetch(status: number, body: unknown) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  );
}

describe('buildMessageRequest', () => {
  it('builds a text message with reply context', () => {
    expect(buildMessageRequest('593987000111', { kind: 'text', body: 'Hola' }, { replyToWamid: 'wamid.X' })).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '593987000111',
      context: { message_id: 'wamid.X' },
      type: 'text',
      text: { body: 'Hola', preview_url: true },
    });
  });

  it('builds a template with positional and named parameters', () => {
    const req = buildMessageRequest('593', {
      kind: 'template',
      name: 'confirmacion_pedido',
      language: 'es',
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'María', parameter_name: 'nombre' }] }],
    });
    expect(req.template).toEqual({
      name: 'confirmacion_pedido',
      language: { code: 'es' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'María', parameter_name: 'nombre' }] }],
    });
  });

  it('builds up to 3 reply buttons and rejects more', () => {
    const buttons = [
      { id: 'a', title: 'Ver productos' },
      { id: 'b', title: 'Hacer un pedido' },
      { id: 'c', title: 'Hablar con un asesor' },
    ];
    const req = buildMessageRequest('593', { kind: 'buttons', body: '¿Qué deseas?', buttons }) as {
      interactive: { action: { buttons: { reply: { title: string } }[] } };
    };
    expect(req.interactive.action.buttons).toHaveLength(3);
    expect(req.interactive.action.buttons[2]!.reply.title.length).toBeLessThanOrEqual(20);
    expect(() =>
      buildMessageRequest('593', { kind: 'buttons', body: 'x', buttons: [...buttons, { id: 'd', title: 'd' }] }),
    ).toThrow();
  });

  it('builds a list message', () => {
    const req = buildMessageRequest('593', {
      kind: 'list',
      body: 'Elige',
      buttonText: 'Ver opciones',
      sections: [{ title: 'Productos', rows: [{ id: 'p1', title: 'Producto 1' }] }],
    }) as { interactive: { type: string; action: { button: string } } };
    expect(req.interactive.type).toBe('list');
    expect(req.interactive.action.button).toBe('Ver opciones');
  });

  it('uses the uploaded media id, drops captions where Meta does not allow them', () => {
    expect(
      buildMessageRequest('593', { kind: 'media', mediaType: 'image', caption: 'Mira' }, { mediaId: 'M1' }),
    ).toMatchObject({ type: 'image', image: { id: 'M1', caption: 'Mira' } });
    expect(
      buildMessageRequest('593', { kind: 'media', mediaType: 'audio', caption: 'x' }, { mediaId: 'M2' }),
    ).toMatchObject({ type: 'audio', audio: { id: 'M2' } });
    expect(
      buildMessageRequest('593', { kind: 'media', mediaType: 'document', filename: 'factura.pdf' }, { mediaId: 'M3' }),
    ).toMatchObject({ document: { id: 'M3', filename: 'factura.pdf' } });
    expect(() => buildMessageRequest('593', { kind: 'media', mediaType: 'image' })).toThrow();
  });

  it('builds a reaction without reply context', () => {
    const req = buildMessageRequest('593', { kind: 'reaction', messageWamid: 'wamid.Y', emoji: '👍' }, { replyToWamid: 'wamid.Y' });
    expect(req).not.toHaveProperty('context');
    expect(req.reaction).toEqual({ message_id: 'wamid.Y', emoji: '👍' });
  });
});

describe('WhatsAppClient', () => {
  it('sends with bearer auth to the configured version and returns the wamid', async () => {
    const f = fakeFetch(200, { messaging_product: 'whatsapp', contacts: [{ wa_id: '593' }], messages: [{ id: 'wamid.NEW' }] });
    const client = new WhatsAppClient(cfg, f as unknown as typeof fetch);
    await expect(client.sendText('593', 'Hola')).resolves.toEqual({ wamid: 'wamid.NEW', waId: '593' });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://graph.facebook.com/v26.0/123/messages');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer TEST_TOKEN');
  });

  it('maps Meta errors to WhatsAppApiError with a readable title', async () => {
    const f = fakeFetch(400, {
      error: { code: 131047, message: 'Re-engagement message', error_data: { details: 'More than 24 hours have passed' } },
    });
    const client = new WhatsAppClient(cfg, f as unknown as typeof fetch);
    const err = await client.sendText('593', 'Hola').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WhatsAppApiError);
    expect(err).toMatchObject({ code: 131047, title: 'More than 24 hours have passed', kind: 'window_closed', transient: false });
  });

  it('follows template pagination', async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: '1', name: 'a' }], paging: { next: 'https://graph.facebook.com/v26.0/next' } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: '2', name: 'b' }] })));
    const client = new WhatsAppClient(cfg, f as unknown as typeof fetch);
    expect((await client.listTemplates()).map((t) => t.id)).toEqual(['1', '2']);
    expect(f.mock.calls[1]![0]).toBe('https://graph.facebook.com/v26.0/next');
  });
});

describe('error classification', () => {
  it.each([
    [131047, 400, 'window_closed', false],
    [131026, 400, 'undeliverable', false],
    [130429, 400, 'rate_limited', true],
    [131056, 400, 'pair_rate_limited', true],
    [190, 401, 'auth', false],
    [132001, 400, 'template', false],
    [132012, 400, 'template', false],
    [null, 503, 'other', true],
  ] as const)('code %s (http %s) → %s, transient=%s', (code, http, kind, transient) => {
    expect(classifyMetaError(code, http)).toBe(kind);
    expect(new WhatsAppApiError(http, code, 'x').transient).toBe(transient);
  });
});
