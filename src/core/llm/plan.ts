import { sharesStem } from '../matching/text';
import type { Grid, TargetPlan } from '../types';
import type { ClaudeClient } from './client';
import { MAPPING_SYSTEM, PLAN_SYSTEM, PROMPT_VERSION, mappingSchema, planSchema } from './prompts';
import { columnLetter } from '../google';

const cell = (v: unknown) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, 60));

/** Asks Claude to confirm/adjust the heuristic layout using the user's task description. */
export async function refinePlanWithLlm(
  client: ClaudeClient,
  grid: Grid,
  heuristic: TargetPlan | null,
  sheetName: string,
  task: string,
  signal?: AbortSignal,
): Promise<{ plan: TargetPlan; notes: string }> {
  const preview = grid.rows
    .slice(0, 12)
    .map((r, i) => `${i + 1}: ${r.map((v, c) => `${columnLetter(c)}[${c}]=${cell(v)}`).join(' ; ')}`)
    .join('\n');
  const out = await client.callTool({
    model: client.settings.models.plan,
    system: PLAN_SYSTEM,
    content: `Задача пользователя: ${task || '(не указана)'}\n\nЛист «${sheetName}», всего строк: ${grid.rows.length}. Первые строки:\n${preview}\n\nЭвристика предложила: ${heuristic ? JSON.stringify({ header_row: heuristic.headerRow, code_column: heuristic.codeColumn, name_column: heuristic.nameColumn, fill_columns: heuristic.fillColumns }) : 'нет'}`,
    toolName: 'submit_plan',
    toolDescription: 'Сохранить структуру таблицы',
    schema: planSchema,
    maxTokens: 2000,
    cacheScope: `plan:${PROMPT_VERSION}`,
    signal,
  });
  const width = Math.max(...grid.rows.slice(0, 50).map((r) => r.length));
  const valid = (c: number | null) => c === null || (c >= 0 && c < Math.max(width, 1));
  if (!valid(out.code_column) || !valid(out.name_column) || out.fill_columns.some((f) => !valid(f.column)))
    throw new Error('ИИ вернул несуществующий столбец');
  const fillColumns = out.fill_columns.map((f) => ({ index: f.column, header: f.header }));
  return {
    plan: {
      sheetName,
      headerRow: out.header_row,
      codeColumn: out.code_column,
      nameColumn: out.name_column,
      fillColumns,
      mapping: Object.fromEntries(fillColumns.map((c) => [c.index, heuristic?.mapping[c.index] ?? []])),
    },
    notes: out.notes,
  };
}

export interface SourceDescriptor {
  id: string;
  name: string;
  title?: string;
  preview: string;
}

/** Name-based guess: "Мариинская" ↔ "Городская Мариинская больница", "26 больница" ↔ "№ 26". */
export function guessMapping(
  columns: TargetPlan['fillColumns'],
  sources: SourceDescriptor[],
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const s of sources) {
    const haystackName = `${s.name} ${s.title ?? ''}`;
    let best: { col: number; score: number } | null = null;
    for (const c of columns) {
      // file name / title is a stronger signal than the document body
      const score = sharesStem(c.header, haystackName) * 2 + sharesStem(c.header, s.preview);
      if (score > 0.99 && (!best || score > best.score)) best = { col: c.index, score };
    }
    out[s.id] = best?.col ?? null;
  }
  return out;
}

export async function mapSourcesWithLlm(
  client: ClaudeClient,
  columns: TargetPlan['fillColumns'],
  sources: SourceDescriptor[],
  task: string,
  signal?: AbortSignal,
): Promise<Record<string, { column: number | null; reason: string }>> {
  const content = [
    `Задача пользователя: ${task || '(не указана)'}`,
    `Заполняемые столбцы: ${columns.map((c) => `[${c.index}] ${c.header}`).join('; ')}`,
    '',
    ...sources.map(
      (s) =>
        `<source id="${s.id}" name="${s.name}"${s.title ? ` title="${s.title}"` : ''}>\n${s.preview.slice(0, 1500)}\n</source>`,
    ),
  ].join('\n');
  const out = await client.callTool({
    model: client.settings.models.plan,
    system: MAPPING_SYSTEM,
    content,
    toolName: 'submit_mapping',
    toolDescription: 'Сохранить соответствие источников столбцам',
    schema: mappingSchema,
    maxTokens: 2000,
    cacheScope: `mapping:${PROMPT_VERSION}`,
    signal,
  });
  const valid = new Set(columns.map((c) => c.index));
  const res: Record<string, { column: number | null; reason: string }> = {};
  for (const m of out.mapping)
    res[m.source_id] = { column: m.column !== null && valid.has(m.column) ? m.column : null, reason: m.reason };
  return res;
}
