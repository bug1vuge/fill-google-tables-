import { GoogleApi, parseGoogleLink } from '../google';
import type { MatchResult, TargetPlan, TargetRow } from '../types';
import { SourceLoadError } from '../util/errors';
import {
  FILL_COLORS,
  REPORT_HEADER,
  noteFor,
  reportRows,
  reviewRows,
  shouldWrite,
  type TargetData,
  type WriteOptions,
} from './target';

export async function readTargetGoogle(api: GoogleApi, url: string, signal?: AbortSignal): Promise<TargetData> {
  const link = parseGoogleLink(url);
  if (!link || link.type !== 'sheet') throw new SourceLoadError('Это не ссылка на Google Таблицу', 'bad_link');
  const meta = await api.getSpreadsheet(link.id, signal);
  const sheets = [];
  // Put the sheet from the link (#gid=...) first.
  const ordered = [...meta.sheets].sort(
    (a, b) => Number(String(b.properties.sheetId) === link.gid) - Number(String(a.properties.sheetId) === link.gid),
  );
  for (const s of ordered) {
    const rows = await api.readValues(link.id, s.properties.title, signal);
    sheets.push({ name: s.properties.title, grid: { label: s.properties.title, rows }, sheetId: s.properties.sheetId });
  }
  return { title: meta.properties.title, sheets, origin: { type: 'google', spreadsheetId: link.id } };
}

function hexToRgb(argb: string) {
  const n = parseInt(argb.slice(2), 16);
  return { red: ((n >> 16) & 255) / 255, green: ((n >> 8) & 255) / 255, blue: (n & 255) / 255 };
}

export async function writeTargetGoogle(
  api: GoogleApi,
  target: TargetData,
  plan: TargetPlan,
  rows: TargetRow[],
  results: MatchResult[],
  opts: WriteOptions,
  signal?: AbortSignal,
): Promise<{ written: number; reportSheet: string }> {
  if (target.origin.type !== 'google') throw new Error('Цель не является Google Таблицей');
  const id = target.origin.spreadsheetId;
  const sheet = target.sheets.find((s) => s.name === plan.sheetName);
  if (!sheet || sheet.sheetId === undefined) throw new Error(`Лист «${plan.sheetName}» не найден`);
  const byRow = new Map(rows.map((r) => [r.rowNumber, r]));
  const toWrite = results.filter((r) => {
    const row = byRow.get(r.rowNumber);
    return row && shouldWrite(r, row.existing[r.columnIndex] ?? null, opts);
  });

  await api.writeCells(
    id,
    plan.sheetName,
    toWrite.map((r) => ({ row: r.rowNumber, col: r.columnIndex, value: r.record!.price })),
    signal,
  );
  if (opts.addNotes || opts.highlight) {
    await api.annotateCells(
      id,
      sheet.sheetId,
      toWrite.map((r) => ({
        row: r.rowNumber,
        col: r.columnIndex,
        note: opts.addNotes ? noteFor(r, opts.sourceNames) : '',
        color: opts.highlight && r.confidence ? hexToRgb(FILL_COLORS[r.confidence]) : undefined,
      })),
      signal,
    );
  }
  const stamp = new Date().toLocaleString('ru-RU').replace(/[:/\\?*[\]]/g, '.');
  const reportSheet = `Отчёт ИИ ${stamp}`.slice(0, 99);
  await api.addSheetWithValues(id, reportSheet, [REPORT_HEADER, ...reportRows(results, rows, plan, opts)], signal);
  const review = reviewRows(results, rows, plan, opts);
  if (review.length)
    await api.addSheetWithValues(id, `К проверке ${stamp}`.slice(0, 99), [REPORT_HEADER, ...review], signal);
  return { written: toWrite.length, reportSheet };
}
