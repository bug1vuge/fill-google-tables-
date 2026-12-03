/**
 * Deterministic checks of "essential attributes" of a medical service.
 *
 * The LLM is good at reading names but occasionally ignores rules such as
 * "a head-of-department appointment is not an ordinary appointment". These
 * checks are cheap, explainable and run on every LLM decision.
 */

export type Visit = 'primary' | 'repeat';
export type Specialist = 'head' | 'phd' | 'dsc' | 'professor' | 'highcat' | 'named' | 'chief';

const lower = (s: string) => s.toLowerCase().replace(/ё/g, 'е');

export function visitType(name: string): Visit | null {
  const s = lower(name);
  const p = /первичн/.test(s);
  const r = /повторн/.test(s);
  if (p === r) return null;
  return p ? 'primary' : 'repeat';
}

const SPECIALIST_PATTERNS: Array<[Specialist, RegExp]> = [
  ['head', /зав\.?\s*(отд|отделени)|заведующ/],
  ['phd', /к\.?\s?м\.?\s?н|кандидат\S*\s+медицинск/],
  ['dsc', /д\.?\s?м\.?\s?н|доктор\S*\s+медицинск/],
  ['professor', /профессор/],
  ['highcat', /высш\S*\s*кат/],
  ['chief', /главн\S*\s+врач|начальник/],
];

/** Surname + initials, e.g. "Ушкац А.К." or "А.К. Ушкац". */
const NAMED_RE = /[А-ЯЁ][а-яё]+\s+[А-ЯЁ]\.\s?[А-ЯЁ]\.|[А-ЯЁ]\.\s?[А-ЯЁ]\.\s?[А-ЯЁ][а-яё]+/;

export function specialistMarkers(name: string): Set<Specialist> {
  const s = lower(name);
  const out = new Set<Specialist>();
  for (const [k, re] of SPECIALIST_PATTERNS) if (re.test(s)) out.add(k);
  if (NAMED_RE.test(name)) out.add('named');
  return out;
}

/** Only consultations/appointments carry specialist categories in price lists. */
function isAppointment(name: string): boolean {
  return /при[её]м|осмотр|консультац|посещени/i.test(name);
}

export interface AttributeCheck {
  ok: boolean;
  /** 'reject' – clearly a different service; 'doubt' – keep only as a suggestion. */
  severity?: 'reject' | 'doubt';
  reason?: string;
}

const LABEL: Record<Specialist, string> = {
  head: 'зав. отделением',
  phd: 'к.м.н.',
  dsc: 'д.м.н.',
  professor: 'профессор',
  highcat: 'высшая категория',
  named: 'именной врач',
  chief: 'главный врач/начальник',
};

const describe = (s: Set<Specialist>) => (s.size ? [...s].map((x) => LABEL[x]).join(', ') : 'без категории');

export function checkAttributes(target: string, source: string): AttributeCheck {
  const vt = visitType(target);
  const vs = visitType(source);
  if (vt && vs && vt !== vs)
    return {
      ok: false,
      severity: 'reject',
      reason: `Не совпадает вид приёма: у нас ${vt === 'primary' ? 'первичный' : 'повторный'}, в источнике ${vs === 'primary' ? 'первичный' : 'повторный'}`,
    };

  if (isAppointment(target) || isAppointment(source)) {
    const mt = specialistMarkers(target);
    const ms = specialistMarkers(source);
    const overlap = [...mt].some((m) => ms.has(m));
    // Academic ranks are close enough to each other (д.м.н. ~ профессор).
    const academic = (s: Set<Specialist>) => s.has('dsc') || s.has('professor');
    if (mt.size === 0 && ms.size > 0)
      return { ok: false, severity: 'doubt', reason: `У нас приём без категории, в источнике — ${describe(ms)}` };
    if (mt.size > 0 && ms.size === 0)
      return {
        ok: false,
        severity: 'doubt',
        reason: `У нас приём специалиста (${describe(mt)}), в источнике — без категории`,
      };
    if (mt.size > 0 && !overlap && !(academic(mt) && academic(ms)))
      return {
        ok: false,
        severity: 'doubt',
        reason: `Разные категории специалиста: у нас ${describe(mt)}, в источнике ${describe(ms)}`,
      };
  }
  return { ok: true };
}

/** Price sanity check against the organisation's own price for the same row. */
export function checkPriceRatio(ours: number | null | undefined, theirs: number, maxRatio = 4): AttributeCheck {
  if (!ours || ours <= 0 || !theirs) return { ok: true };
  const ratio = theirs / ours;
  if (ratio > maxRatio || ratio < 1 / maxRatio) {
    const times = ratio > 1 ? ratio : 1 / ratio;
    return {
      ok: false,
      severity: 'doubt',
      reason: `Цена отличается от нашей в ${times.toFixed(1).replace('.', ',')} раза — вероятно, другой объём или состав услуги`,
    };
  }
  return { ok: true };
}
