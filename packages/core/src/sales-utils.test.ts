import { describe, expect, it } from 'vitest';
import type { campaigns } from '@crm/db';
import { matchCampaign } from './campaigns';
import { normalizeProvince } from './ecuador';
import { normalizePhone } from './phone';

describe('normalizePhone', () => {
  it.each([
    ['0999774777', '593999774777'],
    ['+593 99 977 4777', '593999774777'],
    ['593999774777', '593999774777'],
    ['00593999774777', '593999774777'],
    ['999774777', '593999774777'],
  ])('%s → %s', (input, out) => expect(normalizePhone(input)).toBe(out));

  it('rejects garbage', () => {
    expect(normalizePhone('abc')).toBeNull();
    expect(normalizePhone('')).toBeNull();
    expect(normalizePhone('12')).toBeNull();
  });
});

describe('normalizeProvince', () => {
  it.each([
    ['Pichincha', 'PICHINCHA'],
    ['santo domingo', 'SANTO DOMINGO DE LOS TSACHILAS'],
    ['Los Ríos', 'LOS RIOS'],
    ['Cañar', 'CAÑAR'],
    ['Quito', 'PICHINCHA'],
    ['guayaquil', 'GUAYAS'],
    ['provincia del Guayas', 'GUAYAS'],
  ])('%s → %s', (input, out) => expect(normalizeProvince(input)).toBe(out));

  it('returns null for unknown places', () => {
    expect(normalizeProvince('Lima')).toBeNull();
    expect(normalizeProvince('')).toBeNull();
  });
});

type C = typeof campaigns.$inferSelect;
const base = { productId: null, angle: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };
const list: C[] = [
  { ...base, id: 'meta-id', name: 'Meta por ID', source: 'meta', matchType: 'ad_id', matchValue: '120200000000000' },
  { ...base, id: 'tiktok', name: 'TikTok reloj', source: 'tiktok', matchType: 'code', matchValue: '#TT01' },
  { ...base, id: 'meta-kw', name: 'Meta impresora', source: 'meta', matchType: 'keyword', matchValue: 'impresora portátil' },
  { ...base, id: 'off', name: 'Inactiva', source: 'tiktok', matchType: 'code', matchValue: '#OLD', isActive: false },
];

describe('matchCampaign', () => {
  it('matches a Meta ad by id from the CTWA referral', () => {
    expect(matchCampaign(list, { text: 'Hola', referral: { source_id: '120200000000000' } })?.id).toBe('meta-id');
  });

  it('matches a TikTok code inside the pre-filled message, case-insensitive', () => {
    expect(matchCampaign(list, { text: 'Hola, quiero el reloj #tt01 por favor', referral: null })?.id).toBe('tiktok');
  });

  it('matches Meta keywords in the ad headline (accents ignored)', () => {
    expect(matchCampaign(list, { text: 'Hola', referral: { headline: 'Impresora Portatil sin tinta' } })?.id).toBe('meta-kw');
  });

  it('ignores inactive campaigns and returns null without signals', () => {
    expect(matchCampaign(list, { text: 'quiero #OLD', referral: null })).toBeNull();
    expect(matchCampaign(list, { text: 'Hola', referral: null })).toBeNull();
  });
});
