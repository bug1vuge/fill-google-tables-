import type { NormalizedCode } from './matching/codes';

/** Raw cell value as read from any table-like source. */
export type CellValue = string | number | null;

/** A rectangular-ish table of cells (rows may have different lengths). */
export interface Grid {
  /** Human readable origin, e.g. "Лист1" or "Таблица 2". */
  label: string;
  rows: CellValue[][];
}

/** A block of free text sent to the LLM for record extraction. */
export interface TextChunk {
  label: string; // e.g. "стр. 12"
  text: string;
}

/** Page that has no text layer (scanned PDF) and has to be read from an image. */
export interface ImageChunk {
  label: string;
  mediaType: 'image/png' | 'image/jpeg';
  base64: string;
}

export type SourceKind = 'xlsx' | 'csv' | 'docx' | 'pdf' | 'html' | 'text';

/** Content of a source after format-specific parsing, before record extraction. */
export interface ParsedSource {
  kind: SourceKind;
  title?: string;
  grids: Grid[];
  textChunks: TextChunk[];
  imageChunks: ImageChunk[];
  /** First ~2000 characters, used to guess which hospital the file belongs to. */
  preview: string;
}

/** One price-list line extracted from a source. */
export interface SourceRecord {
  id: string;
  sourceId: string;
  rawCode: string | null;
  codes: NormalizedCode[];
  name: string;
  price: number | null;
  /** Label of the price column when a source has several (e.g. "для юр. лиц"). */
  priceLabel?: string;
  section?: string;
  location?: string;
}

export interface SourceInput {
  id: string;
  /** File name or URL shown to the user. */
  name: string;
  origin: { type: 'file'; file: Blob } | { type: 'url'; url: string };
}

/** Row of the target table that needs prices. */
export interface TargetRow {
  /** 1-based row number in the sheet. */
  rowNumber: number;
  rawCode: string | null;
  codes: NormalizedCode[];
  name: string;
  /** Existing values of the columns to fill, keyed by column index (0-based). */
  existing: Record<number, CellValue>;
  /** The organisation's own price for this row (sanity check and LLM hint). */
  referencePrice?: number | null;
}

export interface TargetColumn {
  /** 0-based column index. */
  index: number;
  header: string;
}

/** How the target table is laid out (detected automatically, editable by the user). */
export interface TargetPlan {
  sheetName: string;
  headerRow: number; // 1-based
  codeColumn: number | null; // 0-based
  nameColumn: number;
  fillColumns: TargetColumn[];
  /** Column with the organisation's own price, if any (0-based). */
  priceColumn?: number | null;
  /** sourceId[] per fill column index. */
  mapping: Record<number, string[]>;
}

export type Confidence = 'high' | 'medium' | 'low';

export interface MatchResult {
  rowNumber: number;
  columnIndex: number;
  record: SourceRecord | null;
  confidence: Confidence | null;
  method: 'auto-code' | 'memory' | 'llm-code' | 'llm-name' | 'none' | 'needs-ai' | 'error';
  reason: string;
  candidatesConsidered: number;
  /** Why a person should look at this cell (set by automatic checks). */
  review?: string;
}

export type RunEvent =
  | { type: 'stage'; stage: RunStage; message: string }
  | { type: 'progress'; stage: RunStage; done: number; total: number }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number; requests: number; cachedHits: number };

export type RunStage = 'load' | 'extract' | 'match' | 'write' | 'done';
