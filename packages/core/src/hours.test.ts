import { describe, expect, it } from 'vitest';
import { isWithinBusinessHours, type BusinessHours } from './hours';

// Monday to Friday, 08:00–22:00 Ecuador (UTC-5, no DST)
const cfg: BusinessHours = {
  timezone: 'America/Guayaquil',
  days: {
    mon: [['08:00', '22:00']],
    tue: [['08:00', '22:00']],
    wed: [['08:00', '22:00']],
    thu: [['08:00', '22:00']],
    fri: [['08:00', '22:00']],
    sat: [],
    sun: [],
  },
};

describe('isWithinBusinessHours', () => {
  it.each([
    ['2026-12-02T13:00:00Z', true, 'Wed 08:00 local (opening)'],
    ['2026-12-02T12:59:00Z', false, 'Wed 07:59 local'],
    ['2026-12-03T02:59:00Z', true, 'Wed 21:59 local'],
    ['2026-12-03T03:00:00Z', false, 'Wed 22:00 local (closing, exclusive)'],
    ['2026-12-05T15:00:00Z', false, 'Saturday 10:00 local'],
    ['2026-12-06T15:00:00Z', false, 'Sunday 10:00 local'],
    ['2026-12-05T02:00:00Z', true, 'Friday 21:00 local is Saturday in UTC'],
  ])('%s → %s (%s)', (iso, expected) => {
    expect(isWithinBusinessHours(cfg, new Date(iso))).toBe(expected);
  });

  it('is always open when no schedule is configured', () => {
    expect(isWithinBusinessHours(null, new Date('2026-12-06T03:00:00Z'))).toBe(true);
  });
});
