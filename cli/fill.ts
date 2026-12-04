#!/usr/bin/env node
/**
 * Command-line runner – same engine as the web app, for batch jobs and CI.
 *
 *   ANTHROPIC_API_KEY=... npm run cli -- \
 *     --target price.xlsx \
 *     --source "Мариинская=mariinsky.docx" \
 *     --source "Елизаветинская=https://elizahospital.ru/paid-services/" \
 *     --task "Сравнить цены по кодам номенклатуры" \
 *     --out result.xlsx
 *
 * Without an API key only deterministic steps run (tables + exact codes).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { ClaudeClient, DEFAULT_MODELS } from '../src/core/llm/client';
import { guessMapping, mapSourcesWithLlm } from '../src/core/llm/plan';
import { computeStats, prepareSources, runFill } from '../src/core/pipeline';
import { buildTargetRows, detectTargetPlan, readTargetXlsx, writeXlsx } from '../src/core/target/target';
import type { Confidence, SourceInput } from '../src/core/types';
import { SafeStore, type KeyValueStore } from '../src/core/util/cache';
import { sha256 } from '../src/core/util/hash';
import { errorMessage } from '../src/core/util/errors';
import { KnowledgeBase, learnFromReviewedWorkbook } from '../src/core/knowledge';

class FileStore implements KeyValueStore {
  constructor(private dir: string) {}
  private async path(key: string) {
    return join(this.dir, `${await sha256(key)}.json`);
  }
  async get<T>(key: string) {
    const p = await this.path(key);
    return existsSync(p) ? (JSON.parse(await readFile(p, 'utf8')) as T) : undefined;
  }
  async set<T>(key: string, value: T) {
    await mkdir(this.dir, { recursive: true });
    await writeFile(await this.path(key), JSON.stringify(value));
  }
  async clear() {}
}

const { values } = parseArgs({
  options: {
    target: { type: 'string' },
    sheet: { type: 'string' },
    source: { type: 'string', multiple: true, default: [] },
    task: { type: 'string', default: '' },
    out: { type: 'string' },
    'min-confidence': { type: 'string', default: 'medium' },
    overwrite: { type: 'boolean', default: false },
    'no-name-fallback': { type: 'boolean', default: false },
    concurrency: { type: 'string', default: '4' },
    'model-extract': { type: 'string', default: DEFAULT_MODELS.extract },
    'model-match': { type: 'string', default: DEFAULT_MODELS.match },
    'cache-dir': { type: 'string', default: '.cache' },
    knowledge: { type: 'string' },
    learn: { type: 'string', multiple: true, default: [] },
    help: { type: 'boolean', default: false },
  },
});

function usage(): never {
  console.log(
    `Использование: npm run cli -- --target <файл.xlsx> --source "<столбец>=<файл|url>" [...] [--task "..."] [--out <файл>]`,
  );
  process.exit(1);
}

async function loadKb(): Promise<KnowledgeBase> {
  if (!values.knowledge || !existsSync(values.knowledge)) return new KnowledgeBase();
  return KnowledgeBase.fromFile(JSON.parse(await readFile(values.knowledge, 'utf8')));
}

/** `--learn reviewed.xlsx --knowledge kb.json`: add a person's marks to the knowledge base. */
async function learn() {
  if (!values.knowledge) throw new Error('Укажите --knowledge <файл.json>, куда сохранить базу знаний');
  const kb = await loadKb();
  for (const file of values.learn as string[]) {
    const res = await learnFromReviewedWorkbook(new Uint8Array(await readFile(file)));
    const ch = kb.addAll(res.entries);
    console.log(
      `${basename(file)}: проверено ${res.reviewed}, верно ${res.correct} (${res.reviewed ? Math.round((res.correct / res.reviewed) * 100) : 0}%), добавлено ${ch.added}, обновлено ${ch.updated}`,
    );
    for (const [k, v] of Object.entries(res.byConfidence))
      console.log(`   ${k}: верно ${v.correct} из ${v.correct + v.wrong}`);
  }
  await writeFile(values.knowledge, JSON.stringify(kb.toFile(), null, 1));
  console.log(`База знаний: ${kb.size} решений → ${values.knowledge}`);
}

async function main() {
  if ((values.learn as string[]).length) return learn();
  if (values.help || !values.target) usage();
  const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
  const cache = new SafeStore(new FileStore(values['cache-dir']!));
  const client = apiKey
    ? new ClaudeClient(
        {
          apiKey,
          baseURL: process.env.ANTHROPIC_API_BASE,
          models: { extract: values['model-extract']!, match: values['model-match']!, plan: values['model-match']! },
          maxConcurrency: Number(values.concurrency) || 4,
        },
        cache,
        { onRetry: (m) => console.warn(`  ↻ ${m}`) },
      )
    : undefined;
  if (!client) console.warn('⚠ ANTHROPIC_API_KEY не задан — работают только детерминированные шаги');

  const targetBytes = new Uint8Array(await readFile(values.target));
  const target = await readTargetXlsx(targetBytes, basename(values.target));
  const sheet = target.sheets.find((s) => s.name === values.sheet) ?? target.sheets[0];
  const plan = detectTargetPlan(sheet.grid, sheet.name);
  if (!plan) throw new Error('Не удалось определить структуру таблицы');
  console.log(
    `Лист «${sheet.name}»: заголовок в строке ${plan.headerRow}, столбцы для заполнения: ${plan.fillColumns.map((c) => c.header).join(', ')}`,
  );

  const inputs: SourceInput[] = [];
  const explicit: Record<string, string> = {};
  for (const [i, spec] of (values.source as string[]).entries()) {
    const eq = spec.indexOf('=');
    const column = eq > 0 && !/^https?:/.test(spec) ? spec.slice(0, eq).trim() : '';
    const ref = column ? spec.slice(eq + 1).trim() : spec.trim();
    const id = `s${i + 1}`;
    if (/^https?:\/\//.test(ref)) inputs.push({ id, name: ref, origin: { type: 'url', url: ref } });
    else inputs.push({ id, name: basename(ref), origin: { type: 'file', file: new Blob([await readFile(ref)]) } });
    if (column) explicit[id] = column;
  }

  console.log('Загрузка источников…');
  const prepared = await prepareSources(inputs, { client, log: (m) => console.log(`  ${m}`) }, (s) =>
    console.log(s.error ? `  ✗ ${s.input.name}: ${s.error}` : `  ✓ ${s.input.name} (${s.parsed!.kind})`),
  );

  // Source → column mapping: explicit "Column=" prefix, then name heuristics, then Claude.
  const descriptors = prepared
    .filter((p) => p.parsed)
    .map((p) => ({ id: p.input.id, name: p.input.name, title: p.parsed!.title, preview: p.parsed!.preview }));
  const guess = guessMapping(plan.fillColumns, descriptors);
  const unresolved = descriptors.filter((d) => !explicit[d.id] && guess[d.id] === null);
  const llmMap =
    client && unresolved.length ? await mapSourcesWithLlm(client, plan.fillColumns, unresolved, values.task!) : {};
  for (const d of descriptors) {
    const byName = explicit[d.id]
      ? plan.fillColumns.find((c) => c.header.toLowerCase().includes(explicit[d.id].toLowerCase()))?.index
      : undefined;
    const col = byName ?? guess[d.id] ?? llmMap[d.id]?.column ?? null;
    if (col === null || col === undefined) {
      console.warn(`  ⚠ Не удалось определить столбец для «${d.name}» — источник пропущен`);
      continue;
    }
    plan.mapping[col] = [...(plan.mapping[col] ?? []), d.id];
    console.log(`  «${d.name}» → ${plan.fillColumns.find((c) => c.index === col)?.header}`);
  }

  const rows = buildTargetRows(sheet.grid, plan);
  const started = Date.now();
  const result = await runFill({
    rows,
    plan,
    sources: prepared,
    client,
    options: {
      taskDescription: values.task!,
      nameFallback: !values['no-name-fallback'],
      overwrite: values.overwrite!,
      knowledge: await loadKb(),
    },
    onEvent: (e) => {
      if (e.type === 'log') console.log(`  ${e.level === 'info' ? '·' : e.level === 'warn' ? '⚠' : '✗'} ${e.message}`);
      if (e.type === 'stage') console.log(`▶ ${e.message}`);
      if (e.type === 'progress' && (e.done === e.total || e.done % 20 === 0))
        process.stdout.write(`\r  ${e.stage}: ${e.done}/${e.total}   ${e.done === e.total ? '\n' : ''}`);
    },
  });

  console.log('\nИтог по столбцам (высокая / средняя / низкая / не найдено / нужен ИИ / ошибки):');
  for (const s of computeStats(result.results, plan))
    console.log(`  ${s.header.padEnd(20)} ${s.high} / ${s.medium} / ${s.low} / ${s.none} / ${s.needsAi} / ${s.errors}`);
  if (client)
    console.log(
      `Запросов к Claude: ${client.usage.requests}, токены ввод/вывод: ${client.usage.inputTokens}/${client.usage.outputTokens}, из кэша: ${client.usage.cachedHits}`,
    );

  const sourceNames = Object.fromEntries(inputs.map((i) => [i.id, i.name]));
  const out = await writeXlsx(targetBytes, plan, rows, result.results, {
    minConfidence: values['min-confidence'] as Confidence,
    overwrite: values.overwrite!,
    addNotes: true,
    highlight: true,
    sourceNames,
  });
  const outPath = values.out ?? values.target.replace(/\.xlsx$/i, '') + ' (заполнено).xlsx';
  await writeFile(outPath, out.bytes);
  console.log(`Записано ячеек: ${out.written}. Файл: ${outPath} (${Math.round((Date.now() - started) / 1000)} с)`);
}

main().catch((e) => {
  console.error(`Ошибка: ${errorMessage(e)}`);
  process.exit(1);
});
