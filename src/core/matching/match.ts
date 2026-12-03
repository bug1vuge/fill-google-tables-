import type { ClaudeClient } from '../llm/client';
import { MATCHING_SYSTEM, PROMPT_VERSION, matchingSchema } from '../llm/prompts';
import type { Confidence, MatchResult, SourceRecord, TargetPlan, TargetRow } from '../types';
import { chunk, mapSettled } from '../util/async';
import { FatalError, errorMessage } from '../util/errors';
import { NameIndex, similarity } from './text';

export interface MatchOptions {
  client?: ClaudeClient;
  taskDescription?: string;
  /** Use name similarity when a row has no code or no code candidates. */
  nameFallback: boolean;
  overwrite: boolean;
  batchSize?: number;
  maxCandidates?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

/** A target row with candidate records, waiting for a decision. */
export interface PendingMatch {
  row: TargetRow;
  columnIndex: number;
  candidates: SourceRecord[];
  via: 'code' | 'name';
}

export interface MatchPlan {
  decided: MatchResult[];
  pending: PendingMatch[];
}

const AUTO_ACCEPT_SIMILARITY = 0.6;
const AUTO_ACCEPT_WITH_VARIANTS = 0.8;

function isEmpty(v: unknown) {
  return v === null || v === undefined || String(v).trim() === '';
}

/**
 * Deterministic stage: finds candidates for every (row, column) pair and
 * accepts the unambiguous ones without calling the LLM.
 */
export function planMatches(
  rows: TargetRow[],
  plan: TargetPlan,
  recordsBySource: Record<string, SourceRecord[]>,
  opts: Pick<MatchOptions, 'nameFallback' | 'overwrite' | 'maxCandidates'>,
): MatchPlan {
  const maxCandidates = opts.maxCandidates ?? 10;
  const decided: MatchResult[] = [];
  const pending: PendingMatch[] = [];

  // How many target rows share a code: duplicates (variants) always need judgement.
  const targetCodeCount = new Map<string, number>();
  for (const r of rows) for (const c of r.codes) targetCodeCount.set(c.full, (targetCodeCount.get(c.full) ?? 0) + 1);

  for (const column of plan.fillColumns) {
    const sourceIds = plan.mapping[column.index] ?? [];
    const pool = sourceIds.flatMap((id) => recordsBySource[id] ?? []).filter((r) => r.price !== null);
    if (pool.length === 0) continue;

    const byBase = new Map<string, SourceRecord[]>();
    for (const rec of pool)
      for (const base of new Set(rec.codes.map((c) => c.base))) {
        const list = byBase.get(base) ?? [];
        list.push(rec);
        byBase.set(base, list);
      }
    const nameIndex = opts.nameFallback ? new NameIndex(pool, (r) => r.name) : null;

    for (const row of rows) {
      if (!opts.overwrite && !isEmpty(row.existing[column.index])) continue;
      const base = { rowNumber: row.rowNumber, columnIndex: column.index };

      const byCode = new Map<string, SourceRecord>();
      for (const c of row.codes) for (const rec of byBase.get(c.base) ?? []) byCode.set(rec.id, rec);
      let candidates = [...byCode.values()];
      let via: PendingMatch['via'] = 'code';

      if (candidates.length === 0) {
        if (!nameIndex || !row.name) {
          decided.push({
            ...base,
            record: null,
            confidence: null,
            method: 'none',
            reason: 'В источнике нет услуги с таким кодом',
            candidatesConsidered: 0,
          });
          continue;
        }
        candidates = nameIndex.search(row.name, 8, 0.45).map((h) => h.item);
        via = 'name';
        if (candidates.length === 0) {
          decided.push({
            ...base,
            record: null,
            confidence: null,
            method: 'none',
            reason: 'Похожих услуг в источнике не найдено',
            candidatesConsidered: 0,
          });
          continue;
        }
      }

      const exactSet = new Set(row.codes.map((c) => c.full));
      const isExact = (r: SourceRecord) => r.codes.some((c) => exactSet.has(c.full));
      candidates = candidates
        .map((rec) => ({ rec, exact: isExact(rec), sim: similarity(row.name, rec.name) }))
        .sort((a, b) => Number(b.exact) - Number(a.exact) || b.sim - a.sim)
        .slice(0, maxCandidates)
        .map((x) => x.rec);

      // Auto-accept: one exact code on both sides, unique in the target, names agree.
      if (via === 'code') {
        const exact = candidates.filter(isExact);
        const unique = row.codes.length === 1 && (targetCodeCount.get(row.codes[0].full) ?? 0) === 1;
        const samePrice = exact.length > 1 && exact.every((r) => r.price === exact[0].price);
        // Other candidates are hospital-specific variants of the base code (suffixes such as
        // ".001" usually mean "head of department", "named doctor" …). A unique generic
        // target row then corresponds to the exact-code record if the names agree closely.
        const onlyExact = candidates.length === exact.length;
        if (unique && (exact.length === 1 || samePrice)) {
          const sim = similarity(row.name, exact[0].name);
          if (sim >= (onlyExact ? AUTO_ACCEPT_SIMILARITY : AUTO_ACCEPT_WITH_VARIANTS)) {
            decided.push({
              ...base,
              record: exact[0],
              confidence: 'high',
              method: 'auto-code',
              reason: `Совпадает код, сходство названий ${Math.round(sim * 100)}%`,
              candidatesConsidered: candidates.length,
            });
            continue;
          }
        }
      }
      pending.push({ row, columnIndex: column.index, candidates, via });
    }
  }
  return { decided, pending };
}

function formatRecord(id: string, r: SourceRecord): string {
  const parts = [`[${id}]`, r.rawCode ?? 'без кода', '|', r.name, '|', `${r.price} руб.`];
  if (r.priceLabel) parts.push(`| цена для: ${r.priceLabel}`);
  if (r.section) parts.push(`| раздел: ${r.section.slice(0, 120)}`);
  return parts.join(' ');
}

/** LLM stage: resolves pending matches in batches. */
export async function resolveWithLlm(
  pending: PendingMatch[],
  columnLabels: Record<number, string>,
  opts: MatchOptions,
): Promise<MatchResult[]> {
  if (pending.length === 0) return [];
  if (!opts.client) {
    return pending.map((p) => ({
      rowNumber: p.row.rowNumber,
      columnIndex: p.columnIndex,
      record: null,
      confidence: null,
      method: 'needs-ai' as const,
      reason: 'Нужен ИИ: у больницы несколько вариантов услуги или нет точного кода, а API-ключ не задан',
      candidatesConsidered: p.candidates.length,
    }));
  }
  const client = opts.client;
  // Batches never mix columns: one prompt is about one hospital.
  const groups = new Map<number, PendingMatch[]>();
  for (const p of pending) groups.set(p.columnIndex, [...(groups.get(p.columnIndex) ?? []), p]);
  const batches = [...groups.values()].flatMap((g) => chunk(g, opts.batchSize ?? 12));

  let done = 0;
  opts.onProgress?.(0, pending.length);

  const resolveBatch = async (batch: PendingMatch[], attempt = 0): Promise<MatchResult[]> => {
    const ids = new Map<string, { p: PendingMatch; cands: Map<string, SourceRecord> }>();
    const lines: string[] = [];
    for (const p of batch) {
      const tid = `T${p.row.rowNumber}`;
      const cands = new Map<string, SourceRecord>();
      lines.push(`### ${tid}: ${p.row.rawCode ?? 'без кода'} | ${p.row.name}`);
      lines.push(p.via === 'name' ? 'Кандидаты (подобраны по названию, коды не совпали):' : 'Кандидаты:');
      p.candidates.forEach((rec, i) => {
        const cid = `${tid}-${i + 1}`;
        cands.set(cid, rec);
        lines.push(formatRecord(cid, rec));
      });
      lines.push('');
      ids.set(tid, { p, cands });
    }
    const column = columnLabels[batch[0].columnIndex] ?? 'источник';
    const task = opts.taskDescription?.trim();
    const content = [
      `Организация-источник (столбец): ${column}`,
      ...(task ? [`Задача пользователя: ${task}`] : []),
      '',
      'Целевые позиции и кандидаты:',
      '',
      ...lines,
    ].join('\n');

    const out = await client.callTool({
      model: client.settings.models.match,
      system: MATCHING_SYSTEM,
      content,
      toolName: 'submit_matches',
      toolDescription: 'Сохранить результат сопоставления для каждой целевой позиции',
      schema: matchingSchema,
      maxTokens: 8000,
      cacheScope: `match:${PROMPT_VERSION}`,
      signal: opts.signal,
    });

    const results: MatchResult[] = [];
    const answered = new Set<string>();
    for (const m of out.matches) {
      const entry = ids.get(m.target_id);
      if (!entry || answered.has(m.target_id)) continue;
      const rec = m.candidate_id ? entry.cands.get(m.candidate_id) : undefined;
      if (m.candidate_id && !rec) continue; // invalid id → treat as unanswered
      answered.add(m.target_id);
      results.push({
        rowNumber: entry.p.row.rowNumber,
        columnIndex: entry.p.columnIndex,
        record: rec ?? null,
        confidence: rec ? (m.confidence as Confidence) : null,
        method: rec ? (entry.p.via === 'code' ? 'llm-code' : 'llm-name') : 'none',
        reason: m.reason,
        candidatesConsidered: entry.p.candidates.length,
      });
    }
    const missing = batch.filter((p) => !answered.has(`T${p.row.rowNumber}`));
    if (missing.length && attempt < 1) results.push(...(await resolveBatch(missing, attempt + 1)));
    else
      for (const p of missing)
        results.push({
          rowNumber: p.row.rowNumber,
          columnIndex: p.columnIndex,
          record: null,
          confidence: null,
          method: 'error',
          reason: 'Модель не вернула решение по позиции',
          candidatesConsidered: p.candidates.length,
        });
    return results;
  };

  const settled = await mapSettled(
    batches,
    64,
    async (batch) => {
      const r = await resolveBatch(batch);
      done += batch.length;
      opts.onProgress?.(done, pending.length);
      return r;
    },
    opts.signal,
  );

  const results: MatchResult[] = [];
  settled.forEach((s, i) => {
    if (s.ok) results.push(...s.value);
    else {
      if (s.error instanceof FatalError) throw s.error;
      opts.log?.('error', `Ошибка сопоставления пакета: ${errorMessage(s.error)}`);
      for (const p of batches[i])
        results.push({
          rowNumber: p.row.rowNumber,
          columnIndex: p.columnIndex,
          record: null,
          confidence: null,
          method: 'error',
          reason: `Ошибка: ${errorMessage(s.error)}`,
          candidatesConsidered: p.candidates.length,
        });
    }
  });
  return results;
}
