import type { ClaudeClient } from './llm/client';
import type { KnowledgeBase } from './knowledge';
import { planMatches, resolveWithLlm } from './matching/match';
import { extractRecords, type ExtractionReport } from './sources/extract';
import { loadSource, type LoadContext } from './sources/load';
import type { MatchResult, ParsedSource, RunEvent, SourceInput, SourceRecord, TargetPlan, TargetRow } from './types';
import { mapSettled } from './util/async';
import { CancelledError, FatalError, errorMessage, throwIfAborted } from './util/errors';

export interface PreparedSource {
  input: SourceInput;
  parsed?: ParsedSource;
  error?: string;
}

/** Downloads and parses all sources; one broken source never breaks the others. */
export async function prepareSources(
  inputs: SourceInput[],
  ctx: LoadContext,
  onDone?: (s: PreparedSource) => void,
): Promise<PreparedSource[]> {
  const settled = await mapSettled(inputs, 3, (input) => loadSource(input, ctx), ctx.signal);
  return settled.map((s, i) => {
    let prepared: PreparedSource;
    if (s.ok) prepared = { input: inputs[i], parsed: s.value };
    else {
      if (s.error instanceof FatalError && s.error.code !== 'web_fetch_disabled') throw s.error;
      prepared = { input: inputs[i], error: errorMessage(s.error) };
    }
    onDone?.(prepared);
    return prepared;
  });
}

export interface RunOptions {
  taskDescription: string;
  nameFallback: boolean;
  overwrite: boolean;
  knowledge?: KnowledgeBase;
}

export interface RunResult {
  results: MatchResult[];
  extraction: Record<string, ExtractionReport | { error: string }>;
  records: Record<string, SourceRecord[]>;
  warnings: string[];
}

export async function runFill(params: {
  rows: TargetRow[];
  plan: TargetPlan;
  sources: PreparedSource[];
  client?: ClaudeClient;
  options: RunOptions;
  signal?: AbortSignal;
  onEvent?: (e: RunEvent) => void;
}): Promise<RunResult> {
  const { rows, plan, sources, client, options, signal } = params;
  const emit = params.onEvent ?? (() => {});
  const log = (level: 'info' | 'warn' | 'error', message: string) => emit({ type: 'log', level, message });
  const warnings: string[] = [];

  const usedSourceIds = new Set(Object.values(plan.mapping).flat());
  const active = sources.filter((s) => usedSourceIds.has(s.input.id));

  /* ---------- 1. Extraction ---------- */
  emit({ type: 'stage', stage: 'extract', message: 'Извлечение строк прайс-листов из источников' });
  const extraction: RunResult['extraction'] = {};
  const records: Record<string, SourceRecord[]> = {};
  const progress = new Map<string, { done: number; total: number }>();
  const reportProgress = () => {
    let done = 0;
    let total = 0;
    for (const p of progress.values()) {
      done += p.done;
      total += p.total;
    }
    emit({ type: 'progress', stage: 'extract', done, total });
  };

  for (const s of active) {
    throwIfAborted(signal);
    if (!s.parsed) {
      extraction[s.input.id] = { error: s.error ?? 'источник не загружен' };
      warnings.push(`Источник «${s.input.name}» пропущен: ${s.error}`);
      continue;
    }
    try {
      log('info', `Обработка источника «${s.input.name}»…`);
      const report = await extractRecords(s.parsed, s.input.id, {
        client,
        signal,
        onProgress: (done, total) => {
          progress.set(s.input.id, { done, total });
          reportProgress();
        },
      });
      extraction[s.input.id] = report;
      records[s.input.id] = report.records;
      log(
        report.records.length ? 'info' : 'warn',
        `«${s.input.name}»: найдено ${report.records.length} позиций (${report.method === 'table' ? 'таблица' : report.method === 'llm' ? 'ИИ' : 'таблица + ИИ'})` +
          (report.completeness.expected
            ? `; полнота: ${report.completeness.found} из ${report.completeness.expected} строк с кодом и ценой (${Math.floor((report.completeness.found / report.completeness.expected) * 1000) / 10}%)`
            : ''),
      );
      for (const w of report.warnings) log('warn', `«${s.input.name}»: ${w}`);
      if (report.chunksFailed) warnings.push(`«${s.input.name}»: ${report.chunksFailed} фрагм. не обработано`);
    } catch (e) {
      if (e instanceof CancelledError || e instanceof FatalError) throw e;
      extraction[s.input.id] = { error: errorMessage(e) };
      warnings.push(`Источник «${s.input.name}»: ${errorMessage(e)}`);
      log('error', `«${s.input.name}»: ${errorMessage(e)}`);
    }
  }

  /* ---------- 2. Matching ---------- */
  throwIfAborted(signal);
  emit({ type: 'stage', stage: 'match', message: 'Сопоставление услуг' });
  const { decided, pending } = planMatches(rows, plan, records, options);
  log(
    'info',
    `Из базы знаний: ${decided.filter((d) => d.method === 'memory').length}; автоматически по точному коду: ${decided.filter((d) => d.method === 'auto-code').length}; требуют решения ИИ: ${pending.length}; без кандидатов: ${decided.filter((d) => d.method === 'none').length}`,
  );
  const labels = Object.fromEntries(plan.fillColumns.map((c) => [c.index, c.header]));
  const llmResults = await resolveWithLlm(pending, labels, {
    client,
    taskDescription: options.taskDescription,
    nameFallback: options.nameFallback,
    overwrite: options.overwrite,
    knowledge: options.knowledge,
    signal,
    onProgress: (done, total) => emit({ type: 'progress', stage: 'match', done, total }),
    log,
  });

  emit({ type: 'stage', stage: 'done', message: 'Готово' });
  return { results: [...decided, ...llmResults], extraction, records, warnings };
}

export interface ColumnStats {
  columnIndex: number;
  header: string;
  high: number;
  medium: number;
  low: number;
  none: number;
  needsAi: number;
  errors: number;
}

export function computeStats(results: MatchResult[], plan: TargetPlan): ColumnStats[] {
  return plan.fillColumns.map((c) => {
    const rs = results.filter((r) => r.columnIndex === c.index);
    return {
      columnIndex: c.index,
      header: c.header,
      high: rs.filter((r) => r.record && r.confidence === 'high').length,
      medium: rs.filter((r) => r.record && r.confidence === 'medium').length,
      low: rs.filter((r) => r.record && r.confidence === 'low').length,
      none: rs.filter((r) => !r.record && r.method === 'none').length,
      needsAi: rs.filter((r) => r.method === 'needs-ai').length,
      errors: rs.filter((r) => r.method === 'error').length,
    };
  });
}
