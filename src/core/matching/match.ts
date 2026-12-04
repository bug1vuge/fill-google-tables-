import type { ClaudeClient } from '../llm/client';
import {
  MATCHING_SYSTEM,
  MATCH_PROMPT_VERSION,
  SECOND_PASS_NOTE,
  VERIFICATION_SYSTEM,
  matchingSchema,
  verificationSchema,
} from '../llm/prompts';
import { checkAttributes, checkPriceRatio, checkQualifiers, visitType } from './attributes';
import type { KnowledgeBase } from '../knowledge';
import type { Confidence, MatchResult, SourceRecord, TargetPlan, TargetRow } from '../types';
import { chunk, mapSettled } from '../util/async';
import { FatalError, errorMessage } from '../util/errors';
import { NameIndex, canonicalServiceName, similarity } from './text';
import { codesShareBase } from './codes';

export interface MatchOptions {
  client?: ClaudeClient;
  taskDescription?: string;
  /** Use name similarity when a row has no code or no code candidates. */
  nameFallback: boolean;
  overwrite: boolean;
  /** Decisions confirmed by a person in earlier runs. */
  knowledge?: KnowledgeBase;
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
/** Minimum name similarity for a candidate to be re-examined in the second pass. */
const SECOND_PASS_SIMILARITY = 0.5;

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
  opts: Pick<MatchOptions, 'nameFallback' | 'overwrite' | 'maxCandidates' | 'knowledge'>,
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
    // Same service name under a different code (hospital-specific coding).
    const byCanonicalName = new Map<string, SourceRecord[]>();
    for (const rec of pool) {
      const k = canonicalServiceName(rec.name);
      byCanonicalName.set(k, [...(byCanonicalName.get(k) ?? []), rec]);
    }

    for (const row of rows) {
      if (!opts.overwrite && !isEmpty(row.existing[column.index])) continue;
      const base = { rowNumber: row.rowNumber, columnIndex: column.index };

      // 1. A decision a person already confirmed wins over everything else.
      const known = opts.knowledge?.resolve(column.header, row, pool);
      if (known !== undefined) {
        decided.push({
          ...base,
          record: known,
          confidence: known ? 'high' : null,
          method: 'memory',
          reason: known ? 'Подтверждено сотрудником ранее' : 'Сотрудник подтвердил: у больницы нет этой услуги',
          candidatesConsidered: 0,
        });
        continue;
      }

      const byCode = new Map<string, SourceRecord>();
      for (const c of row.codes) for (const rec of byBase.get(c.base) ?? []) byCode.set(rec.id, rec);
      for (const rec of byCanonicalName.get(canonicalServiceName(row.name)) ?? []) byCode.set(rec.id, rec);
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

      // Candidates a person marked as wrong for this row are never offered again.
      if (opts.knowledge) {
        const kb = opts.knowledge;
        candidates = candidates.filter((c) => !kb.isRejected(column.header, row, c));
        if (candidates.length === 0) {
          decided.push({
            ...base,
            record: null,
            confidence: null,
            method: 'none',
            reason: 'Все варианты ранее отклонены сотрудником',
            candidatesConsidered: 0,
          });
          continue;
        }
      }

      // A primary appointment is never priced as a repeat one (and vice versa).
      const vt = visitType(row.name);
      if (vt) {
        const kept = candidates.filter((c) => {
          const vc = visitType(c.name);
          return !vc || vc === vt;
        });
        if (kept.length === 0) {
          decided.push({
            ...base,
            record: null,
            confidence: null,
            method: 'none',
            reason: 'У больницы нет такого вида приёма (первичный/повторный)',
            candidatesConsidered: candidates.length,
          });
          continue;
        }
        candidates = kept;
      }

      const exactSet = new Set(row.codes.map((c) => c.full));
      const isExact = (r: SourceRecord) => r.codes.some((c) => exactSet.has(c.full));
      candidates = candidates
        .map((rec) => ({ rec, exact: isExact(rec), sim: similarity(row.name, rec.name) }))
        .sort((a, b) => Number(b.exact) - Number(a.exact) || b.sim - a.sim)
        .slice(0, maxCandidates)
        .map((x) => x.rec);

      // Auto-accept: same base code and literally the same service name (ignoring payer/VAT notes).
      if (via === 'code') {
        const canon = canonicalServiceName(row.name);
        const same = candidates.filter((c) => canonicalServiceName(c.name) === canon);
        const prices = new Set(same.map((c) => c.price));
        if (same.length >= 1 && prices.size === 1) {
          const checked = applyChecks(
            {
              ...base,
              record: same[0],
              confidence: 'high',
              method: 'auto-code',
              reason: 'Совпадают код и наименование услуги',
              candidatesConsidered: candidates.length,
            },
            row,
          );
          if (checked.confidence === 'high') {
            decided.push(checked);
            continue;
          }
        }
      }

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
            const auto: MatchResult = {
              ...base,
              record: exact[0],
              confidence: 'high',
              method: 'auto-code',
              reason: `Совпадает код, сходство названий ${Math.round(sim * 100)}%`,
              candidatesConsidered: candidates.length,
            };
            const checked = applyChecks(auto, row);
            // Automatic decisions that fail a check go to the LLM instead of being trusted.
            if (checked.confidence === 'high') {
              decided.push(checked);
              continue;
            }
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

const fmtPrice = (n: number | null | undefined) => (n ? `${n} руб.` : 'нет');

/**
 * Deterministic post-checks applied to every decision (automatic or LLM):
 * a different visit type rejects the match, a different specialist category
 * or a price that differs several times from ours turns it into a
 * suggestion (low confidence) that is not written by default.
 */
export function applyChecks(result: MatchResult, row: TargetRow): MatchResult {
  if (!result.record || !result.confidence) return result;
  const attr = checkAttributes(row.name, result.record.name);
  if (!attr.ok && attr.severity === 'reject')
    return { ...result, record: null, confidence: null, method: 'none', reason: attr.reason!, review: undefined };
  const price = checkPriceRatio(row.referencePrice, result.record.price ?? 0);
  const qual = checkQualifiers(row.name, result.record.name);
  const problem = !attr.ok ? attr : !qual.ok ? qual : !price.ok ? price : null;
  if (problem)
    return { ...result, confidence: 'low', review: problem.reason, reason: `${problem.reason}. ИИ: ${result.reason}` };
  return result;
}

/** LLM stage: resolves pending matches in batches, then double-checks uncertain ones. */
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

  const resolveBatch = async (batch: PendingMatch[], attempt = 0, second = false): Promise<MatchResult[]> => {
    const ids = new Map<string, { p: PendingMatch; cands: Map<string, SourceRecord> }>();
    const lines: string[] = [];
    for (const p of batch) {
      const tid = `T${p.row.rowNumber}`;
      const cands = new Map<string, SourceRecord>();
      lines.push(
        `### ${tid}: ${p.row.rawCode ?? 'без кода'} | ${p.row.name} | наша цена: ${fmtPrice(p.row.referencePrice)}`,
      );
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
    const examples = opts.knowledge?.examplesFor(batch.map((p) => p.row.name)) ?? [];
    const content = [
      `Организация-источник (столбец): ${column}`,
      ...(task ? [`Задача пользователя: ${task}`] : []),
      ...(examples.length ? ['', 'Проверенные решения сотрудника по похожим позициям:', ...examples] : []),
      ...(second ? ['', SECOND_PASS_NOTE] : []),
      '',
      'Целевые позиции и кандидаты:',
      '',
      ...lines,
    ].join('\n');

    const out = await client.callTool({
      model: second ? client.settings.models.verify || client.settings.models.match : client.settings.models.match,
      system: MATCHING_SYSTEM,
      content,
      toolName: 'submit_matches',
      toolDescription: 'Сохранить результат сопоставления для каждой целевой позиции',
      schema: matchingSchema,
      maxTokens: 8000,
      cacheScope: `${second ? 'match2' : 'match'}:${MATCH_PROMPT_VERSION}`,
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
      // Different nomenclature codes on both sides mean formally different services:
      // a match found by name alone is never trusted as "high" and is always re-checked.
      let confidence: Confidence | null = rec ? (m.confidence as Confidence) : null;
      if (
        rec &&
        confidence === 'high' &&
        entry.p.row.codes.length > 0 &&
        rec.codes.length > 0 &&
        !codesShareBase(entry.p.row.codes, rec.codes) &&
        canonicalServiceName(rec.name) !== canonicalServiceName(entry.p.row.name)
      )
        confidence = 'medium';
      results.push(
        applyChecks(
          {
            rowNumber: entry.p.row.rowNumber,
            columnIndex: entry.p.columnIndex,
            record: rec ?? null,
            confidence,
            method: rec ? (entry.p.via === 'code' ? 'llm-code' : 'llm-name') : 'none',
            reason: second ? `Повторный анализ: ${m.reason}` : m.reason,
            candidatesConsidered: entry.p.candidates.length,
          },
          entry.p.row,
        ),
      );
    }
    const missing = batch.filter((p) => !answered.has(`T${p.row.rowNumber}`));
    if (missing.length && attempt < 2) {
      // Retry unanswered rows in smaller groups – long batches are where models skip items.
      const parts = attempt === 0 ? [missing] : chunk(missing, 3);
      for (const part of parts) results.push(...(await resolveBatch(part, attempt + 1, second)));
    } else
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

  const rows = new Map(pending.map((p) => [`${p.row.rowNumber}:${p.columnIndex}`, p.row]));
  const alternatives = new Map(pending.map((p) => [`${p.row.rowNumber}:${p.columnIndex}`, p.candidates]));
  const verified = await verifyUncertain(results, rows, columnLabels, opts, alternatives);

  // Pairs the verifier rejected must not come back through the second pass.
  const rejectedPairs = new Set<string>();
  results.forEach((r, i) => {
    const v = verified[i];
    const downgraded = !v.record || (v.confidence === 'low' && r.confidence !== 'low');
    if (r.record && downgraded) rejectedPairs.add(`${r.rowNumber}:${r.columnIndex}:${r.record.id}`);
  });

  /* ---- Second pass: rows left empty although a plausible equivalent exists ---- */
  const byCell = new Map(pending.map((p) => [`${p.row.rowNumber}:${p.columnIndex}`, p]));
  const retry: PendingMatch[] = [];
  for (const r of verified) {
    const unresolved = (!r.record && r.method === 'none') || r.confidence === 'low';
    if (!unresolved) continue;
    const p = byCell.get(`${r.rowNumber}:${r.columnIndex}`);
    if (!p) continue;
    const plausible = p.candidates.filter(
      (c) =>
        !rejectedPairs.has(`${r.rowNumber}:${r.columnIndex}:${c.id}`) &&
        checkAttributes(p.row.name, c.name).ok &&
        checkPriceRatio(p.row.referencePrice, c.price ?? 0).ok &&
        similarity(p.row.name, c.name) >= SECOND_PASS_SIMILARITY,
    );
    if (plausible.length) retry.push({ ...p, candidates: plausible });
  }
  if (retry.length === 0) return verified;
  opts.log?.('info', `Повторный, более внимательный анализ ${retry.length} незаполненных позиций…`);
  const retryGroups = new Map<number, PendingMatch[]>();
  for (const p of retry) retryGroups.set(p.columnIndex, [...(retryGroups.get(p.columnIndex) ?? []), p]);
  const retryBatches = [...retryGroups.values()].flatMap((g) => chunk(g, 8));
  const second = await mapSettled(retryBatches, 64, (b) => resolveBatch(b, 0, true), opts.signal);
  const improved = new Map<string, MatchResult>();
  second.forEach((s) => {
    if (!s.ok) {
      if (s.error instanceof FatalError) throw s.error;
      opts.log?.('warn', `Повторный анализ части позиций не удался: ${errorMessage(s.error)}`);
      return;
    }
    for (const r of s.value)
      if (r.record && (r.confidence === 'high' || r.confidence === 'medium'))
        improved.set(`${r.rowNumber}:${r.columnIndex}`, {
          ...r,
          review: r.confidence === 'medium' ? 'Найдено при повторном анализе' : undefined,
        });
  });
  opts.log?.('info', `Повторный анализ нашёл соответствие ещё для ${improved.size} позиций`);
  return verified.map((r) => improved.get(`${r.rowNumber}:${r.columnIndex}`) ?? r);
}

/**
 * Second opinion: every medium-confidence match is re-checked by the model
 * with a strict yes/no question. Disagreement turns the cell into a suggestion
 * for a person (or drops it when the services are different).
 */
export async function verifyUncertain(
  results: MatchResult[],
  rows: Map<string, TargetRow>,
  columnLabels: Record<number, string>,
  opts: MatchOptions,
  /** Other variants of the service at the hospital (shown so the verifier knows if it is split). */
  alternatives?: Map<string, SourceRecord[]>,
): Promise<MatchResult[]> {
  const client = opts.client;
  // Medium matches, plus "high" LLM matches whose names barely overlap.
  const toCheck = results.filter((r) => {
    if (!r.record) return false;
    if (r.confidence === 'medium') return true;
    const row = rows.get(`${r.rowNumber}:${r.columnIndex}`);
    return r.confidence === 'high' && r.method.startsWith('llm') && !!row && similarity(row.name, r.record.name) < 0.5;
  });
  if (!client || toCheck.length === 0) return results;
  opts.log?.('info', `Перепроверка ${toCheck.length} совпадений со средней уверенностью…`);
  opts.onProgress?.(0, toCheck.length);

  const verdicts = new Map<MatchResult, { verdict: 'same' | 'similar' | 'different'; reason: string }>();
  let done = 0;
  const batches = chunk(toCheck, 20);
  const settled = await mapSettled(
    batches,
    64,
    async (batch) => {
      const pairs = batch.map((r, i) => {
        const row = rows.get(`${r.rowNumber}:${r.columnIndex}`)!;
        return {
          id: `P${i + 1}`,
          r,
          text: [
            `[P${i + 1}] НАША: ${row.name} (наша цена: ${fmtPrice(row.referencePrice)})`,
            `      ИХ (${columnLabels[r.columnIndex] ?? ''}): ${r.record!.rawCode ?? ''} ${r.record!.name} (${r.record!.price} руб.${r.record!.priceLabel ? `, ${r.record!.priceLabel}` : ''})`,
            `      Другие варианты у больницы: ${
              (alternatives?.get(`${r.rowNumber}:${r.columnIndex}`) ?? [])
                .filter((c) => c.id !== r.record!.id)
                .slice(0, 6)
                .map((c) => `«${c.name.slice(0, 90)}» ${c.price} руб.`)
                .join('; ') || 'нет (услуга не разделена на варианты)'
            }`,
          ].join('\n'),
        };
      });
      const out = await client.callTool({
        model: client.settings.models.verify || client.settings.models.match,
        system: VERIFICATION_SYSTEM,
        content: `Проверь пары:\n\n${pairs.map((p) => p.text).join('\n\n')}`,
        toolName: 'submit_verdicts',
        toolDescription: 'Сохранить вердикт по каждой паре',
        schema: verificationSchema,
        maxTokens: 4000,
        cacheScope: `verify:${MATCH_PROMPT_VERSION}`,
        signal: opts.signal,
      });
      for (const v of out.verdicts) {
        const pair = pairs.find((p) => p.id === v.pair_id);
        // "similar" without a named difference is just hesitation, not a reason to drop a match
        const verdict = v.verdict === 'similar' && v.difference === 'none' ? 'same' : v.verdict;
        if (pair) verdicts.set(pair.r, { verdict, reason: v.reason });
      }
      done += batch.length;
      opts.onProgress?.(done, toCheck.length);
    },
    opts.signal,
  );
  for (const s of settled)
    if (!s.ok) {
      if (s.error instanceof FatalError) throw s.error;
      opts.log?.('warn', `Перепроверка части совпадений не удалась: ${errorMessage(s.error)}`);
    }

  return results.map((r) => {
    const v = verdicts.get(r);
    if (!v)
      return r.record && r.confidence === 'medium'
        ? { ...r, review: 'Средняя уверенность, перепроверка не выполнена' }
        : r;
    if (v.verdict === 'same') return { ...r, reason: `${r.reason} Перепроверка: та же услуга.` };
    if (v.verdict === 'similar' && r.confidence === 'high')
      return {
        ...r,
        confidence: 'medium',
        review: `Перепроверка сомневается: ${v.reason}`,
        reason: `${r.reason} Перепроверка: ${v.reason}`,
      };
    if (v.verdict === 'similar')
      return {
        ...r,
        confidence: 'low',
        review: `Перепроверка: похожая, но не та же услуга — ${v.reason}`,
        reason: `${r.reason} Перепроверка: ${v.reason}`,
      };
    return {
      ...r,
      record: null,
      confidence: null,
      method: 'none',
      review: undefined,
      reason: `Перепроверка отклонила: ${v.reason}`,
    };
  });
}
