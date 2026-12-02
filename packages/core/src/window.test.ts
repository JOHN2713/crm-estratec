import { describe, expect, it } from 'vitest';
import { computeWindowExpiry, isWindowOpen } from './window';

describe('24h service window', () => {
  const inbound = new Date('2026-12-01T10:00:00Z');

  it('expires exactly 24h after the last inbound message', () => {
    expect(computeWindowExpiry(inbound).toISOString()).toBe('2026-12-02T10:00:00.000Z');
  });

  it('is open before expiry and closed at/after it', () => {
    const expiry = computeWindowExpiry(inbound);
    expect(isWindowOpen(expiry, new Date('2026-12-02T09:59:59Z'))).toBe(true);
    expect(isWindowOpen(expiry, new Date('2026-12-02T10:00:00Z'))).toBe(false);
    expect(isWindowOpen(expiry, new Date('2026-12-03T00:00:00Z'))).toBe(false);
  });

  it('is closed when the contact never wrote', () => {
    expect(isWindowOpen(null)).toBe(false);
    expect(isWindowOpen(undefined)).toBe(false);
  });
});
