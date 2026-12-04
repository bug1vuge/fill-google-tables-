import ExcelJS from 'exceljs';
import { codeLikeness, parseCodes } from '../matching/codes';
import { parsePrice, priceLikeness } from '../matching/price';
import { loadWorkbook, worksheetToGrid } from '../sources/parsers';
import type { CellValue, Confidence, Grid, MatchResult, TargetColumn, TargetPlan, TargetRow } from '../types';
import { SourceLoadError } from '../util/errors';
import { CORRECTION_HEADER, VERDICT_HEADER } from '../knowledge';

/** The table being filled: either an uploaded workbook or a Google Sheet. */
export interface TargetData {
  title: string;
  sheets: Array<{ name: string; grid: Grid; sheetId?: number }>;
  origin: { type: 'xlsx'; bytes: Uint8Array } | { type: 'google'; spreadsheetId: string };
}

export async function readTargetXlsx(bytes: Uint8Array, title: string): Promise<TargetData> {
  const wb = await loadWorkbook(bytes);
  const sheets = wb.worksheets
    .filter((ws) => ws.state === 'visible' || ws.state === undefined)
    .map((ws) => ({ name: ws.name, grid: worksheetToGrid(ws) }));
  if (sheets.length === 0) throw new SourceLoadError('В книге нет видимых листов', 'no_sheets');
  return { title, sheets, origin: { type: 'xlsx', bytes } };
}

const text = (v: CellValue | undefined) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim());

/** Heuristic layout detection. The user can adjust everything in the UI. */
export function detectTargetPlan(grid: Grid, sheetName: string): TargetPlan | null {
  const rows = grid.rows;
  if (rows.length < 2) return null;
  let headerIdx = rows.slice(0, 30).findIndex((r) => {
    const t = r.map((c) => text(c).toLowerCase());
    return t.some((x) => /код/.test(x)) && t.some((x) => /наимен|услуг|название/.test(x));
  });
  if (headerIdx < 0) headerIdx = 0;
  const header = rows[headerIdx] ?? [];
  const body = rows.slice(headerIdx + 1, headerIdx + 600);
  const width = Math.max(header.length, ...body.slice(0, 50).map((r) => r.length));
  const col = (c: number) => body.map((r) => r[c] ?? null);

  const stats = Array.from({ length: width }, (_, c) => {
    const values = col(c);
    const filled = values.filter((v) => text(v) !== '');
    return {
      c,
      header: text(header[c]),
      fill: filled.length / Math.max(1, body.length),
      code: codeLikeness(values),
      price: priceLikeness(values),
      avgLen: filled.length ? filled.reduce<number>((s, v) => s + text(v).length, 0) / filled.length : 0,
    };
  });

  const codeStat =
    stats.find((s) => /номенклатур/i.test(s.header) && s.code > 0.2) ??
    stats.filter((s) => s.code >= 0.3).sort((a, b) => b.code - a.code)[0];
  const nameStat = stats.filter((s) => s.c !== codeStat?.c && s.fill > 0.3).sort((a, b) => b.avgLen - a.avgLen)[0];
  if (!nameStat) return null;

  // The organisation's own price: a mostly filled, price-like column, preferably with a price header.
  const isPriceHeader = (h: string) => /цен|стоим|руб|тариф/i.test(h);
  const priceStat = stats
    .filter((s) => s.c !== nameStat.c && s.c !== codeStat?.c && s.fill > 0.9 && s.price > 0.7)
    .sort((a, b) => Number(isPriceHeader(b.header)) - Number(isPriceHeader(a.header)) || a.c - b.c)[0];

  // Columns to fill: have a header, sit after the name column and are not complete yet
  // (partially filled columns are allowed — the user may be resuming earlier work).
  const fillColumns: TargetColumn[] = stats
    .filter((s) => s.c > nameStat.c && s.header && s.fill < 0.9 && s.c !== codeStat?.c && s.c !== priceStat?.c)
    .map((s) => ({ index: s.c, header: s.header }));

  return {
    sheetName,
    headerRow: headerIdx + 1,
    codeColumn: codeStat?.c ?? null,
    nameColumn: nameStat.c,
    fillColumns,
    priceColumn: priceStat?.c ?? null,
    mapping: Object.fromEntries(fillColumns.map((c) => [c.index, []])),
  };
}

export function buildTargetRows(grid: Grid, plan: TargetPlan): TargetRow[] {
  const out: TargetRow[] = [];
  for (let i = plan.headerRow; i < grid.rows.length; i++) {
    const row = grid.rows[i];
    const name = text(row[plan.nameColumn]);
    const rawCode = plan.codeColumn !== null ? text(row[plan.codeColumn]) || null : null;
    if (!name && !rawCode) continue;
    const existing: Record<number, CellValue> = {};
    for (const c of plan.fillColumns) existing[c.index] = row[c.index] ?? null;
    const referencePrice =
      plan.priceColumn !== null && plan.priceColumn !== undefined ? parsePrice(row[plan.priceColumn]) : null;
    out.push({ rowNumber: i + 1, rawCode, codes: parseCodes(rawCode), name, existing, referencePrice });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Writing results                                                     */
/* ------------------------------------------------------------------ */

export interface WriteOptions {
  minConfidence: Confidence;
  overwrite: boolean;
  addNotes: boolean;
  highlight: boolean;
  sourceNames: Record<string, string>;
}

const CONF_RANK: Record<Confidence, number> = { high: 3, medium: 2, low: 1 };
export const CONF_LABEL: Record<Confidence, string> = { high: 'высокая', medium: 'средняя', low: 'низкая' };
const METHOD_LABEL: Record<MatchResult['method'], string> = {
  'auto-code': 'точный код',
  memory: 'подтверждено ранее',
  'llm-code': 'ИИ по коду',
  'llm-name': 'ИИ по названию',
  none: 'не найдено',
  'needs-ai': 'нужен ИИ',
  error: 'ошибка',
};

export function shouldWrite(
  r: MatchResult,
  existing: CellValue,
  opts: Pick<WriteOptions, 'minConfidence' | 'overwrite'>,
) {
  if (!r.record || r.record.price === null || !r.confidence) return false;
  if (CONF_RANK[r.confidence] < CONF_RANK[opts.minConfidence]) return false;
  return opts.overwrite || existing === null || existing === undefined || String(existing).trim() === '';
}

export function noteFor(r: MatchResult, sourceNames: Record<string, string>): string {
  if (!r.record) return '';
  const rec = r.record;
  return [
    `Источник: ${sourceNames[rec.sourceId] ?? rec.sourceId}${rec.location ? ` (${rec.location})` : ''}`,
    `${rec.rawCode ?? 'без кода'} — ${rec.name}`,
    rec.priceLabel ? `Цена для: ${rec.priceLabel}` : '',
    `Уверенность: ${r.confidence ? CONF_LABEL[r.confidence] : '—'} (${METHOD_LABEL[r.method]})`,
    r.review ? `⚠ Проверить: ${r.review}` : '',
    r.reason,
  ]
    .filter(Boolean)
    .join('\n');
}

export const FILL_COLORS: Record<Confidence, string> = { high: 'FFE2F0D9', medium: 'FFFFF2CC', low: 'FFFCE4D6' };

export const REPORT_HEADER = [
  'Строка',
  'Код (наш)',
  'Наименование (наше)',
  'Столбец',
  'Цена в источнике',
  'Записано',
  'Уверенность',
  'Метод',
  'Код в источнике',
  'Наименование в источнике',
  'Раздел источника',
  'Где найдено',
  'Обоснование',
  'Что проверить',
  VERDICT_HEADER,
  CORRECTION_HEADER,
];

export function reportRows(
  results: MatchResult[],
  rows: TargetRow[],
  plan: TargetPlan,
  opts: WriteOptions,
): CellValue[][] {
  const byRow = new Map(rows.map((r) => [r.rowNumber, r]));
  const header = new Map(plan.fillColumns.map((c) => [c.index, c.header]));
  return results
    .slice()
    .sort((a, b) => a.rowNumber - b.rowNumber || a.columnIndex - b.columnIndex)
    .map((r) => {
      const row = byRow.get(r.rowNumber);
      const written = row ? shouldWrite(r, row.existing[r.columnIndex] ?? null, opts) : false;
      return [
        r.rowNumber,
        row?.rawCode ?? '',
        row?.name ?? '',
        header.get(r.columnIndex) ?? String(r.columnIndex),
        r.record?.price ?? null,
        written ? 'да' : 'нет',
        r.confidence ? CONF_LABEL[r.confidence] : '',
        METHOD_LABEL[r.method],
        r.record?.rawCode ?? '',
        r.record?.name ?? '',
        r.record?.section ?? '',
        r.record ? `${opts.sourceNames[r.record.sourceId] ?? ''} ${r.record.location ?? ''}`.trim() : '',
        r.reason,
        r.review ?? '',
        '',
        '',
      ];
    });
}

/** Cells a person should look at: suggestions below the threshold and flagged matches. */
export function reviewRows(
  results: MatchResult[],
  rows: TargetRow[],
  plan: TargetPlan,
  opts: WriteOptions,
): CellValue[][] {
  const flagged = results.filter((r) => r.record && (r.review || r.confidence !== 'high'));
  return reportRows(flagged, rows, plan, opts);
}

/** Writes prices into a copy of the original workbook, keeping its formatting. */
export async function writeXlsx(
  bytes: Uint8Array,
  plan: TargetPlan,
  rows: TargetRow[],
  results: MatchResult[],
  opts: WriteOptions,
): Promise<{ bytes: Uint8Array; written: number }> {
  const wb = await loadWorkbook(bytes);
  const ws = wb.getWorksheet(plan.sheetName);
  if (!ws) throw new SourceLoadError(`Лист «${plan.sheetName}» не найден`, 'no_sheet');
  const byRow = new Map(rows.map((r) => [r.rowNumber, r]));
  let written = 0;

  for (const r of results) {
    const row = byRow.get(r.rowNumber);
    if (!row || !shouldWrite(r, row.existing[r.columnIndex] ?? null, opts)) continue;
    const cell = ws.getCell(r.rowNumber, r.columnIndex + 1);
    cell.value = r.record!.price;
    cell.numFmt = '#,##0.00';
    if (opts.addNotes) cell.note = noteFor(r, opts.sourceNames);
    if (opts.highlight && r.confidence)
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL_COLORS[r.confidence] } };
    written++;
  }

  const reportName = uniqueSheetName(wb, 'Отчёт ИИ');
  const report = wb.addWorksheet(reportName);
  report.addRow(REPORT_HEADER).font = { bold: true };
  for (const line of reportRows(results, rows, plan, opts)) report.addRow(line);
  report.views = [{ state: 'frozen', ySplit: 1 }];
  report.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: REPORT_HEADER.length } };
  [8, 16, 50, 16, 14, 10, 12, 14, 18, 50, 30, 24, 50, 50, 16, 26].forEach(
    (w, i) => (report.getColumn(i + 1).width = w),
  );

  // Work list for a person: suggestions that were not trusted automatically.
  const review = reviewRows(results, rows, plan, opts);
  if (review.length) {
    const sheet = wb.addWorksheet(uniqueSheetName(wb, 'К проверке'));
    sheet.addRow(REPORT_HEADER).font = { bold: true };
    for (const line of review) sheet.addRow(line);
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: REPORT_HEADER.length } };
    [8, 16, 50, 16, 14, 10, 12, 14, 18, 50, 30, 24, 50, 50, 16, 26].forEach(
      (w, i) => (sheet.getColumn(i + 1).width = w),
    );
  }

  const out = await wb.xlsx.writeBuffer();
  return { bytes: new Uint8Array(out as ArrayBuffer), written };
}

function uniqueSheetName(wb: ExcelJS.Workbook, base: string): string {
  let name = base;
  for (let i = 2; wb.getWorksheet(name); i++) name = `${base} ${i}`;
  return name;
}
