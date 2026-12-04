import ExcelJS from 'exceljs';
import Papa from 'papaparse';
import { parse as parseHtml, type HTMLElement } from 'node-html-parser';
import type { CellValue, Grid, ImageChunk, ParsedSource, SourceKind, TextChunk } from '../types';
import { SourceLoadError } from '../util/errors';
import { gridToText } from './grid';

/* ------------------------------------------------------------------ */
/* Format detection                                                    */
/* ------------------------------------------------------------------ */

export function detectKind(bytes: Uint8Array, name = '', mime = ''): SourceKind {
  const head = bytes.subarray(0, 8);
  const lower = name.toLowerCase();
  const isZip = head[0] === 0x50 && head[1] === 0x4b;
  if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) return 'pdf';
  if (isZip) {
    if (lower.endsWith('.docx') || mime.includes('wordprocessingml')) return 'docx';
    if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm') || mime.includes('spreadsheetml')) return 'xlsx';
    // Unknown zip: peek at the file list.
    const sample = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
    if (sample.includes('word/')) return 'docx';
    return 'xlsx';
  }
  if (head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0) {
    throw new SourceLoadError(
      'Старый формат Office (.xls/.doc) не поддерживается — пересохраните файл как .xlsx или .docx',
      'legacy_office',
    );
  }
  if (lower.endsWith('.csv') || mime.includes('csv')) return 'csv';
  const text = new TextDecoder().decode(bytes.subarray(0, 2048)).toLowerCase();
  if (mime.includes('html') || /<(html|table|body|!doctype)/.test(text)) return 'html';
  return 'text';
}

/* ------------------------------------------------------------------ */
/* XLSX                                                                */
/* ------------------------------------------------------------------ */

export function excelCellValue(v: ExcelJS.CellValue): CellValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('richText' in v && Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if ('result' in v) return excelCellValue((v as { result: ExcelJS.CellValue }).result ?? null);
    if ('text' in v && typeof (v as { text: unknown }).text === 'string') return (v as { text: string }).text;
    if ('error' in v) return null;
  }
  return String(v);
}

export async function loadWorkbook(bytes: Uint8Array): Promise<ExcelJS.Workbook> {
  const toBuffer = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  try {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(toBuffer(bytes));
    return wb;
  } catch (first) {
    // Files re-saved by other programs (LibreOffice, Python tools, some Excel
    // versions) can store cell notes in a layout ExcelJS cannot read. Notes are
    // not needed to read data, so retry without them.
    try {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(toBuffer(await stripComments(bytes)));
      return wb;
    } catch {
      throw new SourceLoadError(`Не удалось прочитать Excel-файл: ${(first as Error).message}`, 'xlsx_parse', {
        cause: first,
      });
    }
  }
}

/** Removes cell notes (comments + VML drawings) from an .xlsx package. */
export async function stripComments(bytes: Uint8Array): Promise<Uint8Array> {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(bytes);
  const isNotePart = (path: string) => /comments\d*\.xml$|\.vml$/i.test(path);
  for (const path of Object.keys(zip.files)) {
    if (isNotePart(path)) {
      zip.remove(path);
      continue;
    }
    if (/\.rels$/.test(path)) {
      const xml = await zip.file(path)!.async('string');
      zip.file(path, xml.replace(/<Relationship\b[^>]*Type="[^"]*\/(comments|vmlDrawing)"[^>]*\/>/g, ''));
    } else if (/^xl\/worksheets\/[^/]+\.xml$/.test(path)) {
      const xml = await zip.file(path)!.async('string');
      zip.file(path, xml.replace(/<legacyDrawing\b[^>]*\/>/g, ''));
    } else if (path === '[Content_Types].xml') {
      const xml = await zip.file(path)!.async('string');
      zip.file(path, xml.replace(/<Override\b[^>]*PartName="[^"]*(comments\d*\.xml|\.vml)"[^>]*\/>/gi, ''));
    }
  }
  return zip.generateAsync({ type: 'uint8array' });
}

export function worksheetToGrid(ws: ExcelJS.Worksheet): Grid {
  const rows: CellValue[][] = [];
  const count = ws.actualRowCount > 0 ? ws.rowCount : 0;
  for (let r = 1; r <= count; r++) {
    const row = ws.getRow(r);
    const out: CellValue[] = [];
    for (let c = 1; c <= Math.min(ws.columnCount, 200); c++) out.push(excelCellValue(row.getCell(c).value));
    rows.push(out);
  }
  return { label: ws.name, rows };
}

async function parseXlsx(bytes: Uint8Array): Promise<ParsedSource> {
  const wb = await loadWorkbook(bytes);
  const grids = wb.worksheets.filter((ws) => ws.state !== 'veryHidden').map(worksheetToGrid);
  return fromGrids('xlsx', grids);
}

/* ------------------------------------------------------------------ */
/* CSV                                                                 */
/* ------------------------------------------------------------------ */

function parseCsv(text: string): ParsedSource {
  const res = Papa.parse<string[]>(text.replace(/^\uFEFF/, ''), { skipEmptyLines: true, delimiter: '' });
  return fromGrids('csv', [{ label: 'CSV', rows: res.data }]);
}

/* ------------------------------------------------------------------ */
/* HTML (web pages, DOCX via mammoth)                                  */
/* ------------------------------------------------------------------ */

function tableToGrid(table: HTMLElement, label: string): Grid {
  const rows: CellValue[][] = [];
  for (const tr of table.querySelectorAll('tr')) {
    // skip rows of nested tables – they are handled as separate tables
    if (tr.closest('table') !== table) continue;
    const cells: CellValue[] = [];
    for (const cell of tr.childNodes) {
      const el = cell as HTMLElement;
      if (el.tagName !== 'TD' && el.tagName !== 'TH') continue;
      const text = el.textContent.replace(/\s+/g, ' ').trim();
      const span = Math.min(20, Number(el.getAttribute('colspan') ?? 1) || 1);
      for (let i = 0; i < span; i++) cells.push(text || null);
    }
    if (cells.length) rows.push(cells);
  }
  return { label, rows };
}

export function htmlToText(root: HTMLElement): string {
  const blockTags = /^(P|DIV|LI|TR|H[1-6]|BR|SECTION|ARTICLE|UL|OL|TABLE|HEADER|FOOTER)$/;
  const parts: string[] = [];
  const walk = (node: HTMLElement) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        parts.push(child.textContent);
        continue;
      }
      const el = child as HTMLElement;
      const tag = el.tagName ?? '';
      if (/^(SCRIPT|STYLE|NOSCRIPT|SVG|HEAD)$/.test(tag)) continue;
      if (tag === 'TD' || tag === 'TH') {
        walk(el);
        parts.push(' | ');
        continue;
      }
      walk(el);
      if (blockTags.test(tag)) parts.push('\n');
    }
  };
  walk(root);
  return parts
    .join('')
    .replace(/[ \t\u00A0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseHtmlDoc(html: string, kind: SourceKind): ParsedSource {
  const root = parseHtml(html, { blockTextElements: { script: false, style: false, pre: true } });
  const title = root.querySelector('title')?.textContent.trim();
  const tables = root.querySelectorAll('table').filter((t) => !t.querySelector('table'));
  const grids = tables.map((t, i) => tableToGrid(t, `Таблица ${i + 1}`));
  const text = htmlToText(root.querySelector('body') ?? root);
  return { kind, title, grids, textChunks: splitText(text, 'фрагмент'), imageChunks: [], preview: text.slice(0, 2000) };
}

async function parseDocx(bytes: Uint8Array): Promise<ParsedSource> {
  // mammoth ships separate browser/node entry points; both expose convertToHtml.
  const mammoth = (await import('mammoth')).default ?? (await import('mammoth'));
  let html: string;
  try {
    const input =
      typeof window === 'undefined'
        ? { buffer: Buffer.from(bytes) }
        : { arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer };
    html = (await mammoth.convertToHtml(input as never)).value;
  } catch (e) {
    throw new SourceLoadError(`Не удалось прочитать DOCX: ${(e as Error).message}`, 'docx_parse', { cause: e });
  }
  return parseHtmlDoc(`<body>${html}</body>`, 'docx');
}

/* ------------------------------------------------------------------ */
/* PDF                                                                 */
/* ------------------------------------------------------------------ */

export type PageRenderer = (page: unknown, label: string) => Promise<ImageChunk | null>;

interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
}

let pdfjsPromise: Promise<typeof import('pdfjs-dist/legacy/build/pdf.mjs')> | null = null;
let pdfWorkerSrc: string | null = null;

/** Browser builds must point pdf.js at its worker script (Vite `?url` import). */
export function configurePdfWorker(src: string): void {
  pdfWorkerSrc = src;
}

function loadPdfjs() {
  pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs').then((m) => {
    if (pdfWorkerSrc) m.GlobalWorkerOptions.workerSrc = pdfWorkerSrc;
    return m;
  });
  return pdfjsPromise;
}

/** Rebuilds visual lines from positioned glyph runs; wide gaps become " | " column separators. */
export function itemsToLines(items: PdfTextItem[]): string {
  const sorted = items
    .filter((i) => i.str.trim() !== '')
    .map((i) => ({ str: i.str, x: i.transform[4], y: i.transform[5], w: i.width, h: Math.abs(i.transform[3]) || 8 }))
    .sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: (typeof sorted)[] = [];
  for (const it of sorted) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(line[0].y - it.y) <= Math.max(2, it.h * 0.35)) line.push(it);
    else lines.push([it]);
  }
  return lines
    .map((line) => {
      line.sort((a, b) => a.x - b.x);
      let out = '';
      let end = -Infinity;
      for (const it of line) {
        const gap = it.x - end;
        if (out) out += gap > it.h * 1.5 ? ' | ' : gap > it.h * 0.15 ? ' ' : '';
        out += it.str;
        end = it.x + it.w;
      }
      return out.trim();
    })
    .join('\n');
}

async function parsePdf(bytes: Uint8Array, renderer?: PageRenderer): Promise<ParsedSource> {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    data: bytes.slice(),
    useSystemFonts: true,
    disableFontFace: true,
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (e) {
    throw new SourceLoadError(`Не удалось открыть PDF: ${(e as Error).message}`, 'pdf_parse', { cause: e });
  }
  const textChunks: TextChunk[] = [];
  const imageChunks: ImageChunk[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const text = itemsToLines(content.items.filter((i) => 'str' in i) as unknown as PdfTextItem[]);
    const label = `стр. ${p}`;
    if (text.replace(/\s/g, '').length >= 20) textChunks.push({ label, text });
    else if (renderer) {
      const img = await renderer(page, label);
      if (img) imageChunks.push(img);
    }
    page.cleanup();
  }
  await task.destroy();
  const preview = textChunks
    .map((c) => c.text)
    .join('\n')
    .slice(0, 2000);
  return { kind: 'pdf', grids: [], textChunks, imageChunks, preview };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const CHUNK_CHARS = 9000;

/** Splits long text on line boundaries with a small overlap so records are not cut in half. */
export function splitText(text: string, labelPrefix: string, maxChars = CHUNK_CHARS): TextChunk[] {
  const lines = text.split('\n');
  const chunks: TextChunk[] = [];
  let buf: string[] = [];
  let size = 0;
  const flush = () => {
    if (buf.join('').trim()) chunks.push({ label: `${labelPrefix} ${chunks.length + 1}`, text: buf.join('\n') });
  };
  for (const line of lines) {
    if (size + line.length > maxChars && buf.length) {
      flush();
      buf = buf.slice(-3); // overlap
      size = buf.reduce((s, l) => s + l.length, 0);
    }
    buf.push(line);
    size += line.length + 1;
  }
  flush();
  return chunks;
}

function fromGrids(kind: SourceKind, grids: Grid[]): ParsedSource {
  const text = grids.map((g) => gridToText(g, 60)).join('\n');
  return { kind, grids, textChunks: [], imageChunks: [], preview: text.slice(0, 2000) };
}

export interface ParseOptions {
  name?: string;
  mime?: string;
  pdfPageRenderer?: PageRenderer;
}

export async function parseBytes(bytes: Uint8Array, opts: ParseOptions = {}): Promise<ParsedSource> {
  if (bytes.byteLength === 0) throw new SourceLoadError('Файл пустой', 'empty');
  const kind = detectKind(bytes, opts.name, opts.mime);
  switch (kind) {
    case 'pdf':
      return parsePdf(bytes, opts.pdfPageRenderer);
    case 'xlsx':
      return parseXlsx(bytes);
    case 'docx':
      return parseDocx(bytes);
    case 'csv':
      return parseCsv(decodeText(bytes));
    case 'html':
      return parseHtmlDoc(decodeText(bytes), 'html');
    default:
      return parseText(decodeText(bytes));
  }
}

export function parseText(text: string, title?: string): ParsedSource {
  // Text from web_fetch may still be HTML-ish or markdown; tables in markdown become chunks.
  if (/<table[\s>]/i.test(text)) return { ...parseHtmlDoc(text, 'html'), title };
  return {
    kind: 'text',
    title,
    grids: [],
    textChunks: splitText(text, 'фрагмент'),
    imageChunks: [],
    preview: text.slice(0, 2000),
  };
}

/** UTF-8 with a windows-1251 fallback (common for Russian CSV exports). */
export function decodeText(bytes: Uint8Array): string {
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const bad = (utf8.match(/�/g) ?? []).length;
  if (bad > 5 && bad / utf8.length > 0.001) {
    try {
      return new TextDecoder('windows-1251').decode(bytes);
    } catch {
      /* fall through */
    }
  }
  return utf8;
}
