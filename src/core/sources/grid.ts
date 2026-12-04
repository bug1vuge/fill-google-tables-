import type { CellValue, Grid, SourceRecord } from '../types';
import { codeLikeness, parseCodes } from '../matching/codes';
import { parsePrice, priceLikeness } from '../matching/price';

/**
 * Deterministic extraction of price records from a table.
 *
 * Columns are recognised by their content, not by their position:
 *  - code column  – the column where most cells parse as nomenclature codes;
 *  - price column(s) – columns where most cells parse as prices;
 *  - name column  – the column with the longest texts.
 * Rows without a price but with text are treated as section headers
 * ("Консультации", "Для юридических лиц"), which gives the LLM context later.
 *
 * Returns `null` when the table does not look like a price list, so that the
 * caller can fall back to LLM extraction.
 */

export interface GridLayout {
  headerRow: number; // 0-based, -1 if none
  codeCol: number | null;
  nameCol: number;
  priceCols: Array<{ index: number; label: string }>;
}

const SAMPLE = 400;

function cellText(v: CellValue | undefined): string {
  return v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim();
}

export function detectLayout(grid: Grid): GridLayout | null {
  const rows = grid.rows;
  if (rows.length < 3) return null;
  const width = Math.min(40, Math.max(...rows.slice(0, SAMPLE).map((r) => r.length)));
  if (width < 2) return null;

  // Header row: first row (within 40) with words like "код"/"наименование"/"цена".
  let headerRow = -1;
  for (let r = 0; r < Math.min(40, rows.length); r++) {
    const texts = rows[r].map((c) => cellText(c).toLowerCase());
    const hasName = texts.some((t) => /наимен|услуг|название/.test(t));
    const hasPrice = texts.some((t) => /цена|стоим|руб|тариф/.test(t));
    if (hasName && hasPrice) {
      headerRow = r;
      break;
    }
  }

  const body = rows.slice(headerRow + 1, headerRow + 1 + SAMPLE);
  const column = (c: number) => body.map((r) => r[c] ?? null);

  const stats = Array.from({ length: width }, (_, c) => {
    const values = column(c);
    const filled = values.filter((v) => cellText(v) !== '');
    const avgLen = filled.length ? filled.reduce<number>((s, v) => s + cellText(v).length, 0) / filled.length : 0;
    return {
      c,
      fill: filled.length / Math.max(1, body.length),
      code: codeLikeness(values),
      price: priceLikeness(values),
      avgLen,
      header: headerRow >= 0 ? cellText(rows[headerRow][c]) : '',
    };
  });

  const nameCandidates = stats.filter((s) => s.fill > 0.3 && s.code < 0.5 && s.price < 0.5);
  if (nameCandidates.length === 0) return null;
  const nameStat = nameCandidates.reduce((a, b) => (b.avgLen > a.avgLen ? b : a));
  if (nameStat.avgLen < 8) return null;

  const priceCols = stats
    .filter((s) => s.c !== nameStat.c && s.price >= 0.6 && s.fill > 0.2 && s.code < 0.2)
    .filter((s) => !/код|№|n\b|номер|кол-?во|количество/i.test(s.header) || /цен|стоим|руб/i.test(s.header))
    .map((s) => ({ index: s.c, label: s.header }));
  if (priceCols.length === 0) return null;

  const notTaken = (s: (typeof stats)[number]) => s.c !== nameStat.c && !priceCols.some((p) => p.index === s.c);
  // By content; or, for tables that mix nomenclature codes with internal numbers
  // ("1.007", "30.01.001"), by a "Код" header that is not the internal price-list code.
  const codeStat =
    stats.filter((s) => notTaken(s) && s.code >= 0.3).sort((a, b) => b.code - a.code)[0] ??
    stats
      .filter((s) => notTaken(s) && s.code > 0.05 && /код/i.test(s.header) && !/прейскурант/i.test(s.header))
      .sort((a, b) => b.code - a.code)[0];

  return { headerRow, codeCol: codeStat?.c ?? null, nameCol: nameStat.c, priceCols };
}

export function recordsFromGrid(
  grid: Grid,
  sourceId: string,
  startIndex = 0,
): { records: SourceRecord[]; layout: GridLayout; leftovers: string[] } | null {
  const layout = detectLayout(grid);
  if (!layout) return null;
  const records: SourceRecord[] = [];
  const leftovers: string[] = [];
  let section: string | undefined;
  let idx = startIndex;
  const multiPrice = layout.priceCols.length > 1;

  for (let r = layout.headerRow + 1; r < grid.rows.length; r++) {
    const row = grid.rows[r];
    const name = cellText(row[layout.nameCol]);
    const rawCode = layout.codeCol !== null ? cellText(row[layout.codeCol]) || null : null;
    const prices = layout.priceCols.map((p) => ({ p, value: parsePrice(row[p.index]) }));
    const hasPrice = prices.some((x) => x.value !== null);

    if (!hasPrice) {
      if (rawCode && parseCodes(rawCode).length > 0) {
        // A service row whose price could not be parsed ("20000-", "договорная") –
        // hand it to the LLM instead of silently dropping it.
        if (name) leftovers.push(row.map(cellText).filter(Boolean).join(' | '));
        continue;
      }
      // Section header: a text row without price (merged cells often repeat the text).
      const texts = [...new Set(row.map(cellText).filter((t) => t && !/^[\d.\s]+$/.test(t)))];
      if (texts.length > 0 && texts.join(' ').length < 200) section = texts.join(' / ');
      continue;
    }
    if (!name) continue;
    for (const { p, value } of prices) {
      if (value === null) continue;
      records.push({
        id: `${sourceId}#${idx++}`,
        sourceId,
        rawCode,
        codes: parseCodes(rawCode),
        name,
        price: value,
        priceLabel: multiPrice ? p.label || `столбец ${p.index + 1}` : undefined,
        section,
        location: `${grid.label}, строка ${r + 1}`,
      });
    }
  }
  return { records, layout, leftovers };
}

/** Plain-text rendering of a grid (for LLM fallback and previews). */
export function gridToText(grid: Grid, maxRows = Infinity): string {
  return grid.rows
    .slice(0, maxRows)
    .map((r) =>
      r
        .map(cellText)
        .join(' | ')
        .replace(/(\s\|\s)+$/, ''),
    )
    .filter((l) => l.replace(/[|\s]/g, '') !== '')
    .join('\n');
}
