/**
 * Normalisation of Russian medical service codes
 * (Номенклатура медицинских услуг, приказ Минздрава № 804н).
 *
 * Shapes:  A01.01.001[.001...]  – "A" codes:  NN.NN.NNN
 *          B01.001.001[.001...] – "B" codes:  NN.NNN.NNN
 *
 * Real-world price lists are messy:
 *  - Cyrillic look-alikes are used instead of Latin letters ("В01.001.001");
 *  - spaces or dots after the letter ("А 11.18.001", "А.16.20.001");
 *  - the letter is dropped completely ("01.001.001.005");
 *  - several codes in one cell ("A06.09.007 / A06.09.007.002");
 *  - hospital-specific suffixes (".1", ".005") mark variants of one service.
 */

export interface NormalizedCode {
  /** Full normalised code, e.g. "B01.003.001.1". */
  full: string;
  /** Letter + first three segments, e.g. "B01.003.001". */
  base: string;
}

const HOMOGLYPHS: Record<string, string> = {
  А: 'A',
  В: 'B',
  С: 'C',
  Е: 'E',
  Н: 'H',
  К: 'K',
  М: 'M',
  О: 'O',
  Р: 'P',
  Т: 'T',
  Х: 'X',
  У: 'Y',
  а: 'A',
  в: 'B',
  с: 'C',
  е: 'E',
  н: 'H',
  к: 'K',
  м: 'M',
  о: 'O',
  р: 'P',
  т: 'T',
  х: 'X',
  у: 'Y',
};

export function latinize(s: string): string {
  return s.replace(/[АВСЕНКМОРТХУавсенкмортху]/g, (ch) => HOMOGLYPHS[ch] ?? ch);
}

// optional letter, optional separators, then 2 digits and 2..6 more dot-separated groups
const CODE_RE = /(?:^|[^A-Z0-9.])([A-Z])?[\s.]{0,2}(\d{2}(?:\.\d{1,3}){2,6})(?![\d])/g;

/** Infers the missing letter from the code shape (A: NN.NN.NNN, B: NN.NNN.NNN). */
function inferLetter(segments: string[]): string | null {
  if (segments.length < 3 || segments[0].length !== 2 || segments[2].length !== 3) return null;
  if (segments[1].length === 2) return 'A';
  if (segments[1].length === 3) return 'B';
  return null;
}

/**
 * Extracts every nomenclature code from a cell.
 * Returns an empty array when the text does not look like a code.
 */
export function parseCodes(raw: unknown): NormalizedCode[] {
  if (raw === null || raw === undefined) return [];
  const text = latinize(String(raw))
    .toUpperCase()
    .replace(/[\u00A0\u2007\u202F]/g, ' ');
  const out: NormalizedCode[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(CODE_RE)) {
    const segments = m[2].split('.');
    const letter = m[1] ?? inferLetter(segments);
    if (!letter) continue;
    // Only known nomenclature classes; "D"/"F" etc. are internal codes but still usable.
    const full = `${letter}${segments.join('.')}`;
    if (seen.has(full)) continue;
    seen.add(full);
    out.push({ full, base: `${letter}${segments.slice(0, 3).join('.')}` });
  }
  return out;
}

export function codesShareBase(a: NormalizedCode[], b: NormalizedCode[]): boolean {
  return a.some((x) => b.some((y) => x.base === y.base));
}

export function codesExactMatch(a: NormalizedCode[], b: NormalizedCode[]): boolean {
  return a.some((x) => b.some((y) => x.full === y.full));
}

/** Fraction of non-empty values that parse as codes – used to detect code columns. */
export function codeLikeness(values: unknown[]): number {
  const nonEmpty = values.filter((v) => v !== null && v !== undefined && String(v).trim() !== '');
  if (nonEmpty.length === 0) return 0;
  const hits = nonEmpty.filter((v) => {
    const s = String(v).trim();
    return s.length <= 80 && parseCodes(s).length > 0;
  }).length;
  return hits / nonEmpty.length;
}
