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

/* ------------------------------------------------------------------ */
/* Qualifiers: words that change what exactly is done                  */
/* ------------------------------------------------------------------ */

/** Word boundary that works for Cyrillic (JS `\b` is ASCII-only). */
const B = '(?<![a-zа-я0-9])';
const E = '(?![a-zа-я0-9])';
const re = (body: string) => new RegExp(`${B}(?:${body})${E}`, 'g');

/** Abbreviations and synonyms normalised before comparing words. */
const NORMALISE: Array<[RegExp, string]> = [
  [re('мскт|кт'), ' компьютерная томография '],
  [re('мрт'), ' магнитно резонансная томография '],
  [re('узи'), ' ультразвуковое исследование '],
  [re('ээг'), ' электроэнцефалография '],
  [re('энмг'), ' электронейромиография '],
  [re('пцр'), ' полимеразная цепная реакция '],
  [re('ивл'), ' вентиляция '],
  [re('мвп'), ' мочевыводящих путей '],
  // the same surgical access written differently
  [
    /с\s+использованием\s+видеоэндо(скопическ|хирургическ)\S*\s+технолог\S*|видеоэндохирургическ\S*|эндовидеохирург\S*|лапар[оа]скопи\S*/g,
    ' лапароскоп ',
  ],
  // "without contrast" is the same as not mentioning contrast
  [/без\s+(внутривенного\s+)?(болюсного\s+)?контраст\S*/g, ' '],
  [/без\s+(учета\s+)?стоимост\S*(\s+\S+){0,3}/g, ' '],
  // payer / VAT notes
  [/\((?:[^()]*(?:юр\.?\s*лиц|ндс)[^()]*)\)/g, ' '],
];

/** Present on either side and missing on the other → a different method, anatomy or technique. */
const BOTH_SIDES: Record<string, string> = {
  лазер: 'лазерный метод',
  стент: 'стентирование',
  робот: 'роботизированный метод',
  лапароскоп: 'лапароскопический доступ',
  торакоскоп: 'торакоскопический доступ',
  артроскоп: 'артроскопический доступ',
  эндоваскуляр: 'эндоваскулярный доступ',
  радиочастот: 'радиочастотный метод',
  криоаблац: 'криоаблация',
  контраст: 'контрастирование',
  жидкостн: 'жидкостная цитология',
  экскретор: 'экскреторная урография',
  компьютерн: 'компьютерная томография',
  резонансн: 'МРТ',
  полимеразн: 'метод ПЦР',
  иглорефлекс: 'иглорефлексотерапия',
  вентиляц: 'ИВЛ',
  пролонгирован: 'пролонгированное введение',
  инфузион: 'инфузионная терапия',
  капельн: 'капельное введение',
  струйн: 'струйное введение',
  литоэкстракц: 'литоэкстракция',
  троакар: 'троакарный доступ',
  пневмокомпресс: 'пневмокомпрессия',
  челюст: 'челюсти',
  крестц: 'крестцовый отдел',
  предсерд: 'предсердие',
  висцеральн: 'висцеральные ветви',
  подключичн: 'подключичная вена',
  ректороманоскоп: 'ректороманоскопия',
  свободн: 'свободная фракция',
  связанн: 'связанная фракция',
};

/** Matters only when OUR service has it and theirs does not (extra components on our side). */
const OUR_SIDE: Record<string, string> = {
  комплекс: 'комплекс',
  сеанс: 'сеанс процедуры',
  программ: 'составление программы',
  документац: 'оформление документации',
  roma: 'индекс ROMA',
  he4: 'маркер НЕ4',
  не4: 'маркер НЕ4',
  азооспермии: 'фактор азооспермии',
  односторон: 'одна сторона',
  двусторон: 'обе стороны',
  ветв: 'ветви',
  беременност: 'при беременности',
  swine: 'подтип вируса',
};

function normalise(name: string): string {
  let s = ` ${name.toLowerCase().replace(/ё/g, 'е')} `;
  for (const [pattern, rep] of NORMALISE) s = s.replace(pattern, rep);
  return s;
}

function stems(text: string, dict: Record<string, string>): Set<string> {
  const out = new Set<string>();
  for (const w of text.split(/[^a-zа-я0-9]+/).filter(Boolean))
    for (const stem of Object.keys(dict)) if (w.startsWith(stem)) out.add(stem);
  if (out.has('стент') && [...out].some((x) => x !== 'стент' && x.startsWith('стент'))) out.delete('стент');
  return out;
}

const NUMBER_WORDS: Record<string, number> = { одн: 1, один: 1, дв: 2, обо: 2, тр: 3, четыр: 4, пят: 5 };
const UNITS: Array<[RegExp, string]> = [
  [/^пол(е|я|ей|ям)$/, 'поля/зоны'],
  [/^зон/, 'поля/зоны'],
  [/^проекц/, 'проекции'],
  [/^нерв/, 'нервы'],
  [/^глаз/, 'глаза'],
  [/^пальц/, 'пальцы'],
];
/** Units where a price list usually means one study regardless of the number (only a conflict counts). */
const LENIENT_UNITS = new Set(['проекции']);

/** "2 поля", "в двух проекциях", "одного нерва" → { поля: 2, … }. Ranges like "2-3 зоны" → [2,3]. */
export function quantities(name: string): Map<string, number[]> {
  const words = name
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[^a-zа-я0-9-]+/)
    .filter(Boolean);
  const out = new Map<string, number[]>();
  for (let i = 1; i < words.length; i++) {
    const unit = UNITS.find(([u]) => u.test(words[i]))?.[1];
    if (!unit) continue;
    const w = words[i - 1].replace(/-х$/, '');
    let nums: number[] = [];
    const range = w.match(/^(\d+)-(\d+)$/);
    if (range) for (let n = +range[1]; n <= +range[2]; n++) nums.push(n);
    else if (/^\d+$/.test(w)) nums = [+w];
    else {
      const k = Object.keys(NUMBER_WORDS).find((p) => w.startsWith(p));
      if (k) nums = [NUMBER_WORDS[k]];
    }
    if (nums.length) out.set(unit, nums);
  }
  return out;
}

/**
 * A qualifier present in one name but not in the other means the services may
 * differ in method, composition, anatomy or quantity ("уретероскопия (стентирование)"
 * vs "уретероскопия", "2 поля" vs no number). Such matches are kept only as suggestions.
 * Calibrated on 745 cells checked by a person (see evaluation.ts).
 */
export function checkQualifiers(target: string, source: string): AttributeCheck {
  const t = normalise(target);
  const s = normalise(source);
  const tb = stems(t, BOTH_SIDES);
  const sb = stems(s, BOTH_SIDES);
  const onlyOurs = [...tb].filter((x) => !sb.has(x)).map((x) => BOTH_SIDES[x]);
  const onlyTheirs = [...sb].filter((x) => !tb.has(x)).map((x) => BOTH_SIDES[x]);
  const so = stems(s, OUR_SIDE);
  onlyOurs.push(...[...stems(t, OUR_SIDE)].filter((x) => !so.has(x)).map((x) => OUR_SIDE[x]));

  const tq = quantities(target);
  const sq = quantities(source);
  for (const [unit, nums] of tq) {
    const theirs = sq.get(unit);
    if (!theirs) {
      if (!LENIENT_UNITS.has(unit)) onlyOurs.push(`${unit}: ${nums.join('–')}`);
    } else if (!nums.some((n) => theirs.includes(n)))
      return {
        ok: false,
        severity: 'doubt',
        reason: `Разное количество (${unit}): у нас ${nums.join('–')}, в источнике ${theirs.join('–')}`,
      };
  }
  if (onlyOurs.length)
    return { ok: false, severity: 'doubt', reason: `У нас указано: ${onlyOurs.join(', ')} — в источнике нет` };
  if (onlyTheirs.length)
    return { ok: false, severity: 'doubt', reason: `В источнике указано: ${onlyTheirs.join(', ')} — у нас нет` };
  return { ok: true };
}
