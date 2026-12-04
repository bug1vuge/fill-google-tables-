/** Lightweight Russian text normalisation and similarity for candidate ranking. */

const STOP = new Set([
  'и',
  'в',
  'во',
  'на',
  'с',
  'со',
  'по',
  'для',
  'из',
  'от',
  'до',
  'при',
  'без',
  'или',
  'к',
  'о',
  'об',
  'а',
  'не',
  'за',
  'под',
  'над',
  'the',
  'юр',
  'лиц',
  'лица',
]);

export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Crude stemming: Russian words are truncated to 6 chars, which is enough for ranking. */
// Longest endings first; a light stemmer is enough to align inflected forms
// ("врача"/"врачом", "невролога"/"неврологом") without merging different words
// ("электроэнцефалография" vs "электросон"), which plain truncation did.
const ENDINGS =
  /(иями|ями|ами|иях|ого|его|ому|ему|ыми|ими|ией|ия|ие|ий|ий|ая|яя|ое|ее|ые|ие|ый|ой|ом|ем|ах|ях|ов|ев|ам|ям|ую|юю|ью|ей|ии|ы|и|а|я|о|е|у|ю|ь)$/;

export function stem(t: string): string {
  if (/^\d+$/.test(t) || t.length <= 4) return t;
  const cut = t.replace(ENDINGS, '');
  return cut.length >= 3 ? cut : t;
}

export function tokens(s: string): string[] {
  return normalizeText(s)
    .split(' ')
    .filter((t) => t && !STOP.has(t))
    .map(stem);
}

/** Sørensen–Dice coefficient on token multisets (0..1). */
export function similarity(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const t of ta) counts.set(t, (counts.get(t) ?? 0) + 1);
  let common = 0;
  for (const t of tb) {
    const c = counts.get(t) ?? 0;
    if (c > 0) {
      common++;
      counts.set(t, c - 1);
    }
  }
  return (2 * common) / (ta.length + tb.length);
}

/** Inverted index over record names for fast name-based candidate retrieval. */
export class NameIndex<T> {
  private index = new Map<string, Set<number>>();
  constructor(
    private items: T[],
    private getText: (item: T) => string,
  ) {
    items.forEach((item, i) => {
      for (const t of new Set(tokens(getText(item)))) {
        let set = this.index.get(t);
        if (!set) this.index.set(t, (set = new Set()));
        set.add(i);
      }
    });
  }

  search(query: string, limit: number, minScore: number): Array<{ item: T; score: number }> {
    const qt = new Set(tokens(query));
    const hits = new Map<number, number>();
    for (const t of qt) {
      const set = this.index.get(t);
      // very common tokens ("прием", "врача") carry little signal; still count them
      if (set) for (const i of set) hits.set(i, (hits.get(i) ?? 0) + 1);
    }
    const minShared = Math.max(1, Math.ceil(qt.size * 0.3));
    return [...hits.entries()]
      .filter(([, n]) => n >= minShared)
      .map(([i]) => ({ item: this.items[i], score: similarity(query, this.getText(this.items[i])) }))
      .filter((h) => h.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}

/** Header/name fuzzy match: does any 5-letter stem or number of `a` occur in `b`? */
export function sharesStem(label: string, text: string): number {
  const norm = normalizeText(text);
  const stems = normalizeText(label)
    .split(' ')
    .filter((t) => t.length >= 2 && !['больница', 'больницы', 'городская', 'гб', 'спб', 'гбуз'].includes(t))
    .map((t) => (/^\d+$/.test(t) ? t : t.slice(0, 5)))
    .filter((t) => t.length >= 2);
  if (stems.length === 0) return 0;
  let score = 0;
  for (const s of stems) {
    const re = /^\d+$/.test(s) ? new RegExp(`(^|\\D)${s}(\\D|$)`) : new RegExp(`(^|\\s)${s}`);
    if (re.test(norm)) score++;
  }
  return score / stems.length;
}

/**
 * Service name without notes that do not change the service:
 * payer ("для юр лиц"), VAT, asterisks, punctuation and case.
 */
export function canonicalServiceName(s: string): string {
  return normalizeText(
    s
      .replace(/\((?:[^()]*\b(?:юр\.?\s*лиц|юридическ|ндс)[^()]*)\)/gi, ' ')
      .replace(/(?:в\s+(?:том\s+числе|т\.\s?ч\.)\s+)?ндс\s*\d+\s*%/gi, ' ')
      .replace(/\*/g, ' '),
  );
}
