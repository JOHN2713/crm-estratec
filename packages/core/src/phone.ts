/**
 * Normalizes a phone typed by a person into WhatsApp's wa_id format (E.164 without '+').
 *   "0999774777"        -> "593999774777"   (Ecuadorian national format)
 *   "+593 99 977 4777"  -> "593999774777"
 *   "00593999774777"    -> "593999774777"
 * Returns null when it cannot be a valid mobile number.
 */
export function normalizePhone(input: string | null | undefined, countryCode = '593'): string | null {
  if (!input) return null;
  let digits = input.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith(countryCode)) {
    // already international
  } else if (digits.startsWith('0')) {
    digits = countryCode + digits.slice(1);
  } else if (digits.length <= 10) {
    digits = countryCode + digits;
  }
  return /^\d{10,15}$/.test(digits) ? digits : null;
}
