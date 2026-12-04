import type ExcelJS from 'exceljs';
import type { KnowledgeEntry } from './knowledge';
import { parseCodes } from './matching/codes';
import { canonicalServiceName, normalizeText } from './matching/text';
import { excelCellValue, loadWorkbook, worksheetToGrid } from './sources/parsers';
import { buildTargetRows, detectTargetPlan } from './target/target';
import { sha256 } from './util/hash';

/**
 * Quality measurement against a reference ("gold") set of cells checked by a person.
 *
 * Every change of rules, prompts or models should be measured on the same set,
 * otherwise "it feels better" is all we have.
 */

export interface Alternative {
  name: string;
  price: number;
  /** Whether a person confirmed this alternative as the same service. */
  ok: boolean;
}

export type Expectation =
  /** The correct price(s) for the cell. */
  | { kind: 'price'; prices: number[] }
  /** No exact equivalent is known; the listed alternatives are wrong. */
  | { kind: 'empty' }
  /** Only a close (not identical) service is known. */
  | { kind: 'close'; prices: number[] };

export interface GoldItem {
  id: string;
  hospital: string;
  targetCode: string | null;
  targetName: string;
  expect: Expectation;
  alternatives: Alternative[];
  note?: string;
}

export interface GoldFile {
  format: 'fill-google-tables/gold';
  version: 1;
  items: GoldItem[];
}

/* ------------------------------------------------------------------ */
/* Import of a person's verdicts ("Спорные клетки" sheet)              */
/* ------------------------------------------------------------------ */

/** "Осмотр … повторный — 1 150" → { name, price } */
export function splitNamePrice(s: unknown): { name: string; price: number } | null {
  const text = String(s ?? '').trim();
  const m = text.match(/^(.*?)\s*[—–-]\s*([\d\s\u00A0]+(?:[.,]\d+)?)\s*(?:руб\.?)?$/);
  if (!m) return null;
  const price = Number(m[2].replace(/[\s\u00A0]/g, '').replace(',', '.'));
  return Number.isFinite(price) && price > 0 ? { name: m[1].trim(), price } : null;
}

const cellText = (ws: ExcelJS.Worksheet, r: number, c: number) => {
  const v = excelCellValue(ws.getRow(r).getCell(c).value);
  return v === null ? '' : String(v).trim();
};

/**
 * Reads a review where a person compared two tables cell by cell:
 * columns «Больница», «Услуга … [код]», two «Что поставили …» columns and «Итог проверки».
 * The first «Что поставили» column is "theirs" (A), the second "ours" (B), as in the
 * colleague's report; verdicts say which one is right.
 */
export async function importReviewedComparison(bytes: Uint8Array): Promise<GoldItem[]> {
  const wb = await loadWorkbook(bytes);
  const items: GoldItem[] = [];
  for (const ws of wb.worksheets) {
    const header = Array.from({ length: Math.min(ws.columnCount, 30) }, (_, i) => cellText(ws, 1, i + 1));
    const col = (re: RegExp) => header.findIndex((h) => re.test(h)) + 1;
    const cHosp = col(/больниц|организац|столбец/i);
    const cService = col(/^услуга/i);
    const cVerdict = col(/итог/i);
    const put = header.map((h, i) => (/что поставили/i.test(h) ? i + 1 : 0)).filter(Boolean);
    const cWhy = col(/почему|комментар/i);
    if (!cHosp || !cService || !cVerdict || put.length < 2) continue;

    for (let r = 2; r <= ws.rowCount; r++) {
      const hospital = cellText(ws, r, cHosp);
      const service = cellText(ws, r, cService);
      const verdict = cellText(ws, r, cVerdict).toLowerCase();
      if (!hospital || !service || !verdict) continue;
      const m = service.match(/^\[(.*?)\]\s*([\s\S]*)$/);
      const targetCode = m ? m[1].trim() : null;
      const targetName = (m ? m[2] : service).replace(/\s+/g, ' ').trim();
      const a = splitNamePrice(cellText(ws, r, put[0]));
      const b = splitNamePrice(cellText(ws, r, put[1]));

      let expect: Expectation | null = null;
      const alternatives: Alternative[] = [];
      const add = (x: { name: string; price: number } | null, ok: boolean) => x && alternatives.push({ ...x, ok });
      if (/обе годятся/.test(verdict) && a && b) {
        expect = { kind: 'price', prices: [a.price, b.price] };
        add(a, true);
        add(b, true);
      } else if (/права наша|мы правы/.test(verdict) && b) {
        expect = { kind: 'price', prices: [b.price] };
        add(b, true);
        add(a, false);
      } else if (/права их|они правы/.test(verdict) && a) {
        expect = { kind: 'price', prices: [a.price] };
        add(a, true);
        add(b, false);
      } else if (/похожая|другая услуга/.test(verdict) && (a || b)) {
        // the only alternative found is not the same service
        expect = { kind: 'empty' };
        add(a, false);
        add(b, false);
      } else if (/очень близкая/.test(verdict) && (a || b)) {
        const x = (b ?? a)!;
        expect = { kind: 'close', prices: [x.price] };
      }
      if (!expect) continue;
      const id = (await sha256(`${hospital}|${targetCode}|${targetName}`)).slice(0, 16);
      items.push({
        id,
        hospital,
        targetCode,
        targetName,
        expect,
        alternatives,
        note: cWhy ? cellText(ws, r, cWhy) : undefined,
      });
    }
  }
  // the same cell may be listed twice (identical services in different rows)
  return [...new Map(items.map((i) => [i.id, i])).values()];
}

/** Deterministic split: the same item always lands in the same half. */
export function splitGold(items: GoldItem[], trainShare: number): { train: GoldItem[]; test: GoldItem[] } {
  const train: GoldItem[] = [];
  const test: GoldItem[] = [];
  for (const it of items) (parseInt(it.id.slice(0, 8), 16) / 0xffffffff < trainShare ? train : test).push(it);
  return { train, test };
}

/** Turns verdicts into knowledge: confirmed alternatives become matches, wrong ones rejections. */
export function goldToKnowledge(items: GoldItem[]): KnowledgeEntry[] {
  const now = new Date().toISOString();
  const out: KnowledgeEntry[] = [];
  for (const it of items) {
    const base = { hospital: it.hospital, targetCode: it.targetCode, targetName: it.targetName, updatedAt: now };
    const ok = it.expect.kind === 'price' ? it.alternatives.find((a) => a.ok) : undefined;
    if (ok)
      out.push({ ...base, decision: { kind: 'match', sourceCode: null, sourceName: ok.name, sourcePrice: ok.price } });
    for (const a of it.alternatives)
      if (!a.ok)
        out.push({ ...base, decision: { kind: 'reject', sourceCode: null, sourceName: a.name, sourcePrice: a.price } });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Evaluation of a filled workbook                                     */
/* ------------------------------------------------------------------ */

export type Outcome =
  | 'correct' // right price written
  | 'correct-empty' // correctly left empty
  | 'held' // right price found but only suggested («К проверке»)
  | 'close' // a close service written where only a close one exists
  | 'wrong' // a price known to be wrong
  | 'other' // a different price — needs a look
  | 'miss'; // the cell is empty although the right price exists

export const OUTCOME_LABEL: Record<Outcome, string> = {
  correct: 'Верно',
  'correct-empty': 'Верно (пусто)',
  held: 'Верная цена отложена «К проверке»',
  close: 'Близкая услуга',
  wrong: 'Ошибка',
  other: 'Иная цена (проверить)',
  miss: 'Пропуск',
};

export interface EvalLine {
  item: GoldItem;
  outcome: Outcome;
  written: number | null;
  suggested: number | null;
  sourceName: string;
  reason: string;
}

export interface EvalReport {
  lines: EvalLine[];
  notFound: GoldItem[];
  counts: Record<Outcome, number>;
  byHospital: Record<string, Record<Outcome, number>>;
}

const key = (code: string | null, name: string) => `${parseCodes(code)[0]?.full ?? ''}|${canonicalServiceName(name)}`;
const looseKey = (code: string | null, name: string) =>
  `${parseCodes(code)[0]?.full ?? ''}|${canonicalServiceName(name).slice(0, 45)}`;
const num = (v: unknown) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(
    String(v)
      .replace(/[\s\u00A0]/g, '')
      .replace(',', '.'),
  );
  return Number.isFinite(n) ? n : null;
};
const emptyCounts = (): Record<Outcome, number> => ({
  correct: 0,
  'correct-empty': 0,
  held: 0,
  close: 0,
  wrong: 0,
  other: 0,
  miss: 0,
});

/** Evaluates a workbook produced by the service (main sheet + «Отчёт ИИ»). */
export async function evaluateWorkbook(bytes: Uint8Array, gold: GoldItem[]): Promise<EvalReport> {
  const wb = await loadWorkbook(bytes);
  const main = wb.worksheets[0];
  const grid = worksheetToGrid(main);
  const plan = detectTargetPlan(grid, main.name);
  if (!plan) throw new Error('Не удалось определить структуру заполненной таблицы');
  // all header columns after the name column may be hospital columns (they are filled now)
  const header = grid.rows[plan.headerRow - 1] ?? [];
  const hospitalCol = new Map<string, number>();
  header.forEach((h, i) => {
    if (h !== null && i > plan.nameColumn) hospitalCol.set(normalizeText(String(h)), i);
  });

  const rows = buildTargetRows(grid, { ...plan, fillColumns: [] });
  const byKey = new Map<string, number[]>();
  const byLoose = new Map<string, number[]>();
  for (const r of rows) {
    byKey.set(key(r.rawCode, r.name), [...(byKey.get(key(r.rawCode, r.name)) ?? []), r.rowNumber]);
    byLoose.set(looseKey(r.rawCode, r.name), [...(byLoose.get(looseKey(r.rawCode, r.name)) ?? []), r.rowNumber]);
  }

  // Suggestions and explanations from the report sheet.
  const report = new Map<string, { price: number | null; source: string; reason: string }>();
  const rep = wb.getWorksheet('Отчёт ИИ');
  if (rep) {
    const head = Array.from({ length: rep.columnCount }, (_, i) => cellText(rep, 1, i + 1));
    const c = (name: string) => head.findIndex((h) => h.startsWith(name)) + 1;
    const [cRow, cCol, cPrice, cSrc, cWhy] = [
      c('Строка'),
      c('Столбец'),
      c('Цена в источнике'),
      c('Наименование в источнике'),
      c('Обоснование'),
    ];
    for (let r = 2; r <= rep.rowCount; r++)
      report.set(`${cellText(rep, r, cRow)}|${normalizeText(cellText(rep, r, cCol))}`, {
        price: num(cellText(rep, r, cPrice)),
        source: cellText(rep, r, cSrc),
        reason: cellText(rep, r, cWhy),
      });
  }

  const lines: EvalLine[] = [];
  const notFound: GoldItem[] = [];
  const counts = emptyCounts();
  const byHospital: Record<string, Record<Outcome, number>> = {};
  for (const it of gold) {
    const rowNumber = (byKey.get(key(it.targetCode, it.targetName)) ??
      byLoose.get(looseKey(it.targetCode, it.targetName)))?.[0];
    const col = hospitalCol.get(normalizeText(it.hospital));
    if (!rowNumber || col === undefined) {
      notFound.push(it);
      continue;
    }
    const written = num(excelCellValue(main.getRow(rowNumber).getCell(col + 1).value));
    const rep = report.get(`${rowNumber}|${normalizeText(it.hospital)}`);
    const suggested = written === null ? (rep?.price ?? null) : null;
    const e = it.expect;
    const wrongPrices = it.alternatives.filter((a) => !a.ok).map((a) => a.price);
    let outcome: Outcome;
    if (e.kind === 'price') {
      if (written !== null)
        outcome = e.prices.includes(written) ? 'correct' : wrongPrices.includes(written) ? 'wrong' : 'other';
      else outcome = suggested !== null && e.prices.includes(suggested) ? 'held' : 'miss';
    } else if (e.kind === 'empty') {
      outcome = written === null ? 'correct-empty' : wrongPrices.includes(written) ? 'wrong' : 'other';
    } else {
      outcome = written === null ? 'correct-empty' : e.prices.includes(written) ? 'close' : 'other';
    }
    counts[outcome]++;
    (byHospital[it.hospital] ??= emptyCounts())[outcome]++;
    lines.push({ item: it, outcome, written, suggested, sourceName: rep?.source ?? '', reason: rep?.reason ?? '' });
  }
  return { lines, notFound, counts, byHospital };
}

/** Share of cells where the service gave the right answer (incl. correct empties). */
export function accuracy(c: Record<Outcome, number>): number {
  const total = Object.values(c).reduce((s, n) => s + n, 0);
  return total ? (c.correct + c['correct-empty'] + c.close) / total : 0;
}
