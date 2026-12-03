/**
 * Strict price parser. Accepts "1 800,00", "2500", "1800.5", "3 500 руб.", numbers.
 * Rejects anything ambiguous or garbled ("1 2=500,00", "договорная") – a wrong
 * price is worse than an empty cell, so unclear values are left to the LLM/human.
 */
export function parsePrice(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return isPlausiblePrice(raw) ? round2(raw) : null;
  let s = String(raw)
    .replace(/[\u00A0\u2007\u202F\s]/g, '')
    .replace(/(руб\.?|р\.|₽|rub)$/i, '')
    .trim();
  if (!s) return null;
  if (!/^-?[\d.,]+$/.test(s)) return null;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma >= 0 && lastDot >= 0) {
    const dec = lastComma > lastDot ? ',' : '.';
    const thou = dec === ',' ? '.' : ',';
    s = s.split(thou).join('').replace(dec, '.');
  } else if (lastComma >= 0) {
    s = /,\d{1,2}$/.test(s) && s.split(',').length === 2 ? s.replace(',', '.') : s.split(',').join('');
  } else if (lastDot >= 0) {
    const parts = s.split('.');
    if (parts.length > 2 || /\.\d{3}$/.test(s)) s = parts.join('');
  }
  const n = Number(s);
  return Number.isFinite(n) && isPlausiblePrice(n) ? round2(n) : null;
}

export function isPlausiblePrice(n: number): boolean {
  return Number.isFinite(n) && n > 0 && n < 100_000_000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function priceLikeness(values: unknown[]): number {
  const nonEmpty = values.filter((v) => v !== null && v !== undefined && String(v).trim() !== '');
  if (nonEmpty.length === 0) return 0;
  return nonEmpty.filter((v) => parsePrice(v) !== null).length / nonEmpty.length;
}
