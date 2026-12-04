import type Anthropic from '@anthropic-ai/sdk';
import type { ClaudeClient } from '../llm/client';
import { EXTRACTION_SYSTEM, PROMPT_VERSION, extractionSchema, type ExtractionOutput } from '../llm/prompts';
import { latinize, parseCodes } from '../matching/codes';
import { isPlausiblePrice, parsePrice } from '../matching/price';
import { normalizeText } from '../matching/text';
import type { ImageChunk, ParsedSource, SourceRecord, TextChunk } from '../types';
import { mapSettled } from '../util/async';
import { CancelledError, FatalError, TruncatedOutputError, errorMessage } from '../util/errors';
import { gridToText, recordsFromGrid } from './grid';
import { splitText } from './parsers';

export interface ExtractionReport {
  records: SourceRecord[];
  method: 'table' | 'llm' | 'mixed';
  warnings: string[];
  /** LLM rows dropped because their code/price is not present in the source text. */
  rejected: number;
  chunksTotal: number;
  chunksFailed: number;
  /** Lines with a nomenclature code and a price in the document vs. extracted. */
  completeness: { expected: number; found: number; missing: string[] };
}

export interface ExtractOptions {
  client?: ClaudeClient;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

const STRUCTURED_KINDS = new Set(['xlsx', 'csv', 'docx']);
const MAX_SPLIT_DEPTH = 3;

/**
 * Turns a parsed source into price records.
 * Tables are parsed deterministically; everything else (PDF, web pages,
 * scanned pages, unparseable table rows) goes through Claude.
 */
export async function extractRecords(
  parsed: ParsedSource,
  sourceId: string,
  opts: ExtractOptions = {},
): Promise<ExtractionReport> {
  const warnings: string[] = [];
  const records: SourceRecord[] = [];
  let textChunks: TextChunk[] = [];
  let usedTable = false;

  if (STRUCTURED_KINDS.has(parsed.kind)) {
    const leftovers: string[] = [];
    for (const grid of parsed.grids) {
      const res = recordsFromGrid(grid, sourceId, records.length);
      if (res && res.records.length > 0) {
        records.push(...res.records);
        leftovers.push(...res.leftovers);
        usedTable = true;
      }
    }
    if (!usedTable) {
      // Could not recognise columns: let the model read the table as text.
      textChunks = parsed.grids.flatMap((g) => splitText(gridToText(g), g.label));
      if (parsed.textChunks.length && textChunks.length === 0) textChunks = parsed.textChunks;
    } else if (leftovers.length) {
      warnings.push(`${leftovers.length} строк(и) с нераспознанной ценой переданы ИИ на разбор`);
      textChunks = splitText(leftovers.join('\n'), 'нераспознанные строки', 6000);
    }
  } else {
    textChunks = parsed.textChunks;
  }

  let rejected = 0;
  let chunksFailed = 0;
  const llmWork = [
    ...textChunks.map((c) => ({ kind: 'text' as const, chunk: c })),
    ...parsed.imageChunks.map((c) => ({ kind: 'image' as const, chunk: c })),
  ];

  if (llmWork.length > 0) {
    if (!opts.client) {
      warnings.push('Для этого источника нужен ИИ (PDF/веб-страница), но API-ключ не задан');
      chunksFailed = llmWork.length;
    } else {
      let done = 0;
      let recovered = 0;
      opts.onProgress?.(0, llmWork.length);
      const results = await mapSettled(
        llmWork,
        64, // real concurrency is bounded inside ClaudeClient
        async (work) => {
          const rows =
            work.kind === 'text'
              ? await extractTextChunkComplete(opts.client!, work.chunk, opts.signal, (n) => (recovered += n))
              : await extractImageChunk(opts.client!, work.chunk, opts.signal);
          opts.onProgress?.(++done, llmWork.length);
          return { work, rows };
        },
        opts.signal,
      );
      for (const r of results) {
        if (!r.ok) {
          if (r.error instanceof FatalError) throw r.error;
          chunksFailed++;
          warnings.push(`Не удалось обработать фрагмент: ${errorMessage(r.error)}`);
          continue;
        }
        const { work, rows } = r.value;
        const sourceText = work.kind === 'text' ? work.chunk.text : null;
        for (const row of rows) {
          if (row.price === null || !isPlausiblePrice(row.price)) continue;
          if (sourceText && !verifyAgainstText(row, sourceText)) {
            rejected++;
            continue;
          }
          records.push({
            id: `${sourceId}#${records.length}`,
            sourceId,
            rawCode: row.code,
            codes: parseCodes(row.code),
            name: row.name.trim(),
            price: row.price,
            priceLabel: row.price_label ?? undefined,
            section: row.section ?? undefined,
            location: work.chunk.label,
          });
        }
      }
      if (recovered > 0)
        warnings.push(`Контроль полноты: дочитано ${recovered} строк(и), пропущенных при первом чтении`);
      if (rejected > 0)
        warnings.push(`${rejected} строк(и), не подтверждённых исходным текстом, отброшены (защита от ошибок ИИ)`);
    }
  }

  const deduped = dedupe(records);

  // Completeness: every code printed next to a price must be in the result.
  const expected = new Set<string>();
  for (const g of STRUCTURED_KINDS.has(parsed.kind) ? parsed.grids : [])
    for (const row of g.rows) {
      const hasPrice = row.some((c) => {
        const v = parsePrice(c);
        return v !== null && v >= 10;
      });
      if (!hasPrice) continue;
      for (const c of row)
        if (typeof c === 'string' && c.length < 60) for (const code of parseCodes(c)) expected.add(code.full);
    }
  for (const c of textChunks) for (const code of codesOnPriceLines(c.text)) expected.add(code);
  const found = new Set(deduped.flatMap((r) => r.codes.map((c) => c.full)));
  const missing = [...expected].filter((c) => !found.has(c));
  if (expected.size > 0 && missing.length > 0)
    warnings.push(
      `Не извлечено ${missing.length} из ${expected.size} строк с кодом и ценой: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''}`,
    );

  return {
    completeness: { expected: expected.size, found: expected.size - missing.length, missing },
    records: deduped,
    method: usedTable && llmWork.length ? 'mixed' : usedTable ? 'table' : 'llm',
    warnings,
    rejected,
    chunksTotal: llmWork.length,
    chunksFailed,
  };
}

type Row = ExtractionOutput['rows'][number];

/** A line that carries a price: "2 000,00", "1500.00" or a 3+ digit number after a separator. */
const PRICE_IN_LINE = /\d[\d\s\u00A0]*[.,]\d{2}(?!\d)|\|\s*\d{3,}(?:\s|$)/;

/** Nomenclature codes that appear on price lines of a text fragment. */
export function codesOnPriceLines(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split('\n')) {
    // Codes themselves contain ".09"-like fragments, and zero prices ("0,00") mean
    // "no price": remove both before looking for a price.
    const rest = line
      .replace(/[A-ZА-Я]?\s?\.?\d{1,2}(?:\.\d{1,3}){2,}[A-Za-zА-Яа-я]*/g, ' ')
      .replace(/(^|[^\d\s])\s*0[.,]00(?!\d)/g, '$1');
    if (!PRICE_IN_LINE.test(rest)) continue;
    for (const c of parseCodes(line)) out.add(c.full);
  }
  return out;
}

/**
 * Recall guard: every code printed on a price line of the fragment must come
 * back from the model. Missed codes are requested once more explicitly.
 */
async function extractTextChunkComplete(
  client: ClaudeClient,
  chunk: TextChunk,
  signal: AbortSignal | undefined,
  onRecovered: (n: number) => void,
): Promise<Row[]> {
  const rows = await extractTextChunk(client, chunk, signal);
  const got = new Set(rows.flatMap((r) => parseCodes(r.code).map((c) => c.full)));
  const missing = [...codesOnPriceLines(chunk.text)].filter((c) => !got.has(c));
  if (missing.length === 0) return rows;
  try {
    const out = await client.callTool({
      model: client.settings.models.extract,
      system: EXTRACTION_SYSTEM,
      content: `Фрагмент документа (${chunk.label}). Столбцы в строках разделены символом «|».\n\n<fragment>\n${chunk.text}\n</fragment>\n\nПри первом чтении были пропущены строки с кодами: ${missing.join(', ')}. Верни строки прайс-листа ТОЛЬКО для этих кодов (полное наименование, склеенное из переносов, и цену). Если по коду нет цены — не возвращай его.`,
      toolName: 'record_rows',
      toolDescription: 'Сохранить пропущенные строки прайс-листа',
      schema: extractionSchema,
      maxTokens: 16000,
      cacheScope: `extract-recall:${PROMPT_VERSION}`,
      signal,
    });
    const extra = out.rows.filter((r) => parseCodes(r.code).some((c) => missing.includes(c.full)));
    onRecovered(extra.length);
    return [...rows, ...extra];
  } catch (e) {
    if (e instanceof FatalError || e instanceof CancelledError) throw e;
    return rows; // the first answer is still valid
  }
}

async function extractTextChunk(
  client: ClaudeClient,
  chunk: TextChunk,
  signal?: AbortSignal,
  depth = 0,
): Promise<Row[]> {
  try {
    const out = await client.callTool({
      model: client.settings.models.extract,
      system: EXTRACTION_SYSTEM,
      content: `Фрагмент документа (${chunk.label}). Столбцы в строках разделены символом «|».\n\n<fragment>\n${chunk.text}\n</fragment>`,
      toolName: 'record_rows',
      toolDescription: 'Сохранить извлечённые строки прайс-листа',
      schema: extractionSchema,
      maxTokens: 16000,
      cacheScope: `extract:${PROMPT_VERSION}`,
      signal,
    });
    return out.rows;
  } catch (e) {
    // Too many rows for one answer: split the chunk in half and try again.
    if (e instanceof TruncatedOutputError && depth < MAX_SPLIT_DEPTH) {
      const lines = chunk.text.split('\n');
      if (lines.length < 4) throw e;
      const mid = Math.ceil(lines.length / 2);
      const halves: TextChunk[] = [
        { label: `${chunk.label} (ч.1)`, text: lines.slice(0, mid + 2).join('\n') },
        { label: `${chunk.label} (ч.2)`, text: lines.slice(mid - 2).join('\n') },
      ];
      const parts = await Promise.all(halves.map((h) => extractTextChunk(client, h, signal, depth + 1)));
      return parts.flat();
    }
    if (e instanceof CancelledError) throw e;
    throw e;
  }
}

async function extractImageChunk(client: ClaudeClient, chunk: ImageChunk, signal?: AbortSignal): Promise<Row[]> {
  const content: Anthropic.ContentBlockParam[] = [
    { type: 'image', source: { type: 'base64', media_type: chunk.mediaType, data: chunk.base64 } },
    { type: 'text', text: `Скан страницы прайс-листа (${chunk.label}). Извлеки все строки услуг с ценами.` },
  ];
  const out = await client.callTool({
    model: client.settings.models.extract,
    system: EXTRACTION_SYSTEM,
    content,
    toolName: 'record_rows',
    toolDescription: 'Сохранить извлечённые строки прайс-листа',
    schema: extractionSchema,
    maxTokens: 16000,
    cacheScope: `extract-image:${PROMPT_VERSION}`,
    signal,
  });
  return out.rows;
}

/**
 * Guards against hallucinated values: the price (in any common formatting)
 * and the code (after normalisation) must literally occur in the source text.
 */
export function verifyAgainstText(row: Pick<Row, 'code' | 'price'>, text: string): boolean {
  if (row.price === null) return false;
  const compact = text.replace(/[\u00A0\u2007\u202F ]/g, '');
  const intPart = Math.trunc(row.price).toString();
  const frac = Math.round((row.price % 1) * 100);
  const variants = new Set([intPart]);
  if (frac) {
    const f = frac.toString().padStart(2, '0');
    variants
      .add(`${intPart},${f}`)
      .add(`${intPart}.${f}`)
      .add(`${intPart},${f.replace(/0$/, '')}`);
  }
  const priceOk = [...variants].some((v) => new RegExp(`(^|[^\\d])${v.replace('.', '\\.')}([^\\d]|$)`).test(compact));
  if (!priceOk) return false;
  if (row.code) {
    const codes = parseCodes(row.code);
    if (codes.length) {
      const textCodes = new Set(parseCodes(latinize(text).replace(/\n/g, ' ')).map((c) => c.full));
      // codes split by spaces in PDFs ("В01.023. 001") are tolerated via the compact text
      const compactCodes = new Set(parseCodes(latinize(compact)).map((c) => c.full));
      if (!codes.some((c) => textCodes.has(c.full) || compactCodes.has(c.full))) return false;
    }
  }
  return true;
}

function dedupe(records: SourceRecord[]): SourceRecord[] {
  const seen = new Set<string>();
  return records.filter((r) => {
    const key = `${r.codes.map((c) => c.full).join(',')}|${normalizeText(r.name)}|${r.price}|${r.priceLabel ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
