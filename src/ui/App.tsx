import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GoogleApi, parseGoogleLink } from '../core/google';
import { ClaudeClient, type UsageStats } from '../core/llm/client';
import { guessMapping, mapSourcesWithLlm, refinePlanWithLlm } from '../core/llm/plan';
import { computeStats, prepareSources, runFill, type PreparedSource, type RunResult } from '../core/pipeline';
import { readTargetGoogle, writeTargetGoogle } from '../core/target/googleTarget';
import {
  REPORT_HEADER,
  buildTargetRows,
  detectTargetPlan,
  readTargetXlsx,
  reportRows,
  writeXlsx,
  type TargetData,
  type WriteOptions,
} from '../core/target/target';
import type { Confidence, RunStage, SourceInput, TargetPlan } from '../core/types';
import { SafeStore } from '../core/util/cache';
import { CancelledError, errorMessage } from '../core/util/errors';
import { Alert, Badge, Card, DropZone, Progress } from './components/common';
import { PlanEditor } from './components/PlanEditor';
import { ResultsView } from './components/ResultsView';
import { SettingsPanel } from './components/SettingsPanel';
import { IdbStore, downloadBlob, renderPdfPage, toCsv } from './lib/browser';
import { GoogleAuth } from './lib/googleAuth';
import { KnowledgePanel } from './components/KnowledgePanel';
import { clearKnowledge, loadKnowledge, saveKnowledge } from './lib/knowledgeStore';
import { KnowledgeBase } from '../core/knowledge';
import { loadSettings, saveSettings, type AppSettings } from './lib/settings';

const DEFAULT_TASK =
  'Заполни столбцы с названиями больниц ценами на те же услуги из прайс-листов этих больниц. Сопоставляй по коду услуги по номенклатуре и по смыслу наименования (первичный/повторный приём, категория специалиста, объём услуги).';

interface SourceItem {
  input: SourceInput;
  status: 'loading' | 'ready' | 'error';
  prepared?: PreparedSource;
  column: number | null;
  mappedBy?: 'auto' | 'ai' | 'user';
}

interface RunState {
  status: 'idle' | 'running' | 'done' | 'error' | 'cancelled';
  stage?: RunStage;
  stageMessage?: string;
  progress: Partial<Record<RunStage, { done: number; total: number }>>;
  logs: Array<{ level: 'info' | 'warn' | 'error'; message: string; at: string }>;
  usage?: UsageStats;
  result?: RunResult;
  rows?: ReturnType<typeof buildTargetRows>;
  plan?: TargetPlan;
  error?: string;
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
let idCounter = 0;
const newId = () => `src${Date.now().toString(36)}${(idCounter++).toString(36)}`;

export function App() {
  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  const [showSettings, setShowSettings] = useState(false);
  const store = useMemo(() => new SafeStore(new IdbStore(), (e) => console.warn('cache', e)), []);
  const google = useMemo(() => new GoogleAuth(settings.googleClientId), [settings.googleClientId]);
  const [googleUser, setGoogleUser] = useState(false);

  const [target, setTarget] = useState<TargetData | null>(null);
  const [targetError, setTargetError] = useState<string | null>(null);
  const [targetBusy, setTargetBusy] = useState(false);
  const [targetUrl, setTargetUrl] = useState('');
  const [plan, setPlan] = useState<TargetPlan | null>(null);
  const [planNote, setPlanNote] = useState<string | null>(null);
  const [task, setTask] = useState(DEFAULT_TASK);
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [sourceUrl, setSourceUrl] = useState('');
  const [aiBusy, setAiBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'error' | 'warn' | 'info'; text: string } | null>(null);
  const [run, setRun] = useState<RunState>({ status: 'idle', progress: {}, logs: [] });
  const [out, setOut] = useState<Omit<WriteOptions, 'sourceNames'>>({
    minConfidence: 'medium',
    overwrite: false,
    addNotes: true,
    highlight: true,
  });
  const abortRef = useRef<AbortController | null>(null);
  const [knowledge, setKnowledge] = useState<{ kb: KnowledgeBase; builtIn: number }>({
    kb: new KnowledgeBase(),
    builtIn: 0,
  });

  useEffect(() => {
    loadKnowledge().then(setKnowledge, (e) => console.warn('knowledge', e));
  }, []);

  useEffect(() => saveSettings(settings), [settings]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (run.status === 'running') e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [run.status]);

  const makeClient = useCallback(
    (onUsage?: (u: UsageStats) => void, onRetry?: (m: string) => void) =>
      settings.apiKey
        ? new ClaudeClient(
            {
              apiKey: settings.apiKey,
              baseURL: settings.baseURL,
              models: settings.models,
              maxConcurrency: settings.concurrency,
            },
            store,
            { onUsage, onRetry },
          )
        : undefined,
    [settings, store],
  );

  const googleApi = useCallback(() => (googleUser ? new GoogleApi(google.getToken) : undefined), [google, googleUser]);

  const signInGoogle = async () => {
    try {
      await google.signIn();
      setGoogleUser(true);
      return true;
    } catch (e) {
      setNotice({ tone: 'error', text: errorMessage(e) });
      return false;
    }
  };

  /* ---------------- target ---------------- */

  const applyTarget = (data: TargetData) => {
    setTarget(data);
    const candidates = data.sheets.map((s) => detectTargetPlan(s.grid, s.name));
    const best = candidates.find((p) => p && p.fillColumns.length > 0) ?? candidates.find(Boolean) ?? null;
    setPlan(best ?? null);
    setPlanNote(best ? null : 'Не удалось определить структуру автоматически — укажите столбцы вручную.');
    if (!best && data.sheets[0])
      setPlan({
        sheetName: data.sheets[0].name,
        headerRow: 1,
        codeColumn: null,
        nameColumn: 0,
        fillColumns: [],
        mapping: {},
      });
    setRun({ status: 'idle', progress: {}, logs: [] });
  };

  const loadTargetFile = async (file: File) => {
    setTargetBusy(true);
    setTargetError(null);
    try {
      applyTarget(await readTargetXlsx(new Uint8Array(await file.arrayBuffer()), file.name));
    } catch (e) {
      setTargetError(errorMessage(e));
    } finally {
      setTargetBusy(false);
    }
  };

  const loadTargetGoogle = async () => {
    const url = targetUrl.trim();
    if (!parseGoogleLink(url)) return setTargetError('Нужна ссылка вида https://docs.google.com/spreadsheets/d/…');
    if (!googleUser && !(await signInGoogle())) return;
    setTargetBusy(true);
    setTargetError(null);
    try {
      applyTarget(await readTargetGoogle(new GoogleApi(google.getToken), url));
    } catch (e) {
      setTargetError(errorMessage(e));
    } finally {
      setTargetBusy(false);
    }
  };

  const sheet = target?.sheets.find((s) => s.name === plan?.sheetName) ?? null;

  const selectSheet = (name: string) => {
    const s = target?.sheets.find((x) => x.name === name);
    if (!s) return;
    setPlan(
      detectTargetPlan(s.grid, s.name) ?? {
        sheetName: s.name,
        headerRow: 1,
        codeColumn: null,
        nameColumn: 0,
        fillColumns: [],
        mapping: {},
      },
    );
  };

  const refinePlan = async () => {
    const client = makeClient();
    if (!client || !sheet) return setNotice({ tone: 'warn', text: 'Укажите API-ключ в настройках' });
    setAiBusy('plan');
    try {
      const res = await refinePlanWithLlm(client, sheet.grid, plan, sheet.name, task);
      setPlan(res.plan);
      setPlanNote(res.notes);
    } catch (e) {
      setNotice({ tone: 'error', text: `ИИ не смог разобрать структуру: ${errorMessage(e)}` });
    } finally {
      setAiBusy(null);
    }
  };

  // Keep source→column assignments valid when the set of fill columns changes.
  useEffect(() => {
    if (!plan) return;
    const valid = new Set(plan.fillColumns.map((c) => c.index));
    setSources((list) =>
      list.map((s) => (s.column !== null && !valid.has(s.column) ? { ...s, column: null, mappedBy: undefined } : s)),
    );
  }, [plan]);

  /* ---------------- sources ---------------- */

  const loadOne = async (item: SourceItem) => {
    const client = makeClient();
    try {
      const [prepared] = await prepareSources([item.input], {
        client,
        google: googleApi(),
        pdfPageRenderer: renderPdfPage,
      });
      setSources((list) =>
        list.map((s) => {
          if (s.input.id !== item.input.id) return s;
          const next: SourceItem = { ...s, prepared, status: prepared.parsed ? 'ready' : 'error' };
          if (prepared.parsed && next.column === null && plan) {
            const guess = guessMapping(plan.fillColumns, [
              { id: s.input.id, name: s.input.name, title: prepared.parsed.title, preview: prepared.parsed.preview },
            ])[s.input.id];
            if (guess !== null) Object.assign(next, { column: guess, mappedBy: 'auto' });
          }
          return next;
        }),
      );
    } catch (e) {
      setSources((list) =>
        list.map((s) =>
          s.input.id === item.input.id
            ? { ...s, status: 'error', prepared: { input: s.input, error: errorMessage(e) } }
            : s,
        ),
      );
    }
  };

  const addSources = (inputs: SourceInput[]) => {
    const items: SourceItem[] = inputs.map((input) => ({ input, status: 'loading', column: null }));
    setSources((list) => [...list, ...items]);
    items.forEach((i) => void loadOne(i));
  };

  const addUrl = () => {
    const url = sourceUrl.trim();
    if (!url) return;
    try {
      new URL(url);
    } catch {
      return setNotice({ tone: 'error', text: 'Некорректная ссылка' });
    }
    addSources([{ id: newId(), name: url, origin: { type: 'url', url } }]);
    setSourceUrl('');
  };

  const mapWithAi = async () => {
    const client = makeClient();
    if (!client || !plan) return setNotice({ tone: 'warn', text: 'Укажите API-ключ в настройках' });
    const pending = sources.filter((s) => s.status === 'ready' && s.column === null);
    if (!pending.length) return;
    setAiBusy('map');
    try {
      const res = await mapSourcesWithLlm(
        client,
        plan.fillColumns,
        pending.map((s) => ({
          id: s.input.id,
          name: s.input.name,
          title: s.prepared?.parsed?.title,
          preview: s.prepared?.parsed?.preview ?? '',
        })),
        task,
      );
      setSources((list) =>
        list.map((s) =>
          res[s.input.id]?.column != null ? { ...s, column: res[s.input.id].column, mappedBy: 'ai' } : s,
        ),
      );
      const left = pending.filter((s) => res[s.input.id]?.column == null).length;
      if (left)
        setNotice({ tone: 'warn', text: `Для ${left} источник(ов) ИИ не смог определить столбец — выберите вручную` });
    } catch (e) {
      setNotice({ tone: 'error', text: errorMessage(e) });
    } finally {
      setAiBusy(null);
    }
  };

  // Re-guess mapping when the plan appears after sources were added.
  useEffect(() => {
    if (!plan) return;
    setSources((list) => {
      const unmapped = list.filter((s) => s.status === 'ready' && s.column === null);
      if (!unmapped.length) return list;
      const guess = guessMapping(
        plan.fillColumns,
        unmapped.map((s) => ({
          id: s.input.id,
          name: s.input.name,
          title: s.prepared?.parsed?.title,
          preview: s.prepared?.parsed?.preview ?? '',
        })),
      );
      return list.map((s) => (guess[s.input.id] != null ? { ...s, column: guess[s.input.id], mappedBy: 'auto' } : s));
    });
  }, [plan?.fillColumns]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------------- run ---------------- */

  const sourceNames = useMemo(() => Object.fromEntries(sources.map((s) => [s.input.id, s.input.name])), [sources]);
  const mappedSources = sources.filter((s) => s.status === 'ready' && s.column !== null);
  const needsAi = mappedSources.some(
    (s) => s.prepared?.parsed && !['xlsx', 'csv', 'docx'].includes(s.prepared.parsed.kind),
  );
  const blockers = [
    !target && 'загрузите таблицу',
    plan && plan.fillColumns.length === 0 && 'выберите столбцы для заполнения',
    mappedSources.length === 0 && 'добавьте источники и укажите столбцы',
    sources.some((s) => s.status === 'loading') && 'дождитесь загрузки источников',
  ].filter(Boolean) as string[];

  const start = async () => {
    if (!plan || !sheet || blockers.length) return;
    const finalPlan: TargetPlan = {
      ...plan,
      mapping: Object.fromEntries(
        plan.fillColumns.map((c) => [
          c.index,
          mappedSources.filter((s) => s.column === c.index).map((s) => s.input.id),
        ]),
      ),
    };
    const rows = buildTargetRows(sheet.grid, finalPlan);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const at = () => new Date().toLocaleTimeString('ru-RU');
    const addLog = (level: 'info' | 'warn' | 'error', message: string) =>
      setRun((r) => ({ ...r, logs: [...r.logs.slice(-500), { level, message, at: at() }] }));
    setRun({
      status: 'running',
      progress: {},
      logs: [
        {
          level: 'info',
          message: `Строк в таблице: ${rows.length}; решений в базе знаний: ${knowledge.kb.size}`,
          at: at(),
        },
      ],
      rows,
      plan: finalPlan,
    });

    const client = makeClient(
      (u) => setRun((r) => ({ ...r, usage: { ...u } })),
      (m) => addLog('warn', m),
    );
    if (!client)
      addLog('warn', 'API-ключ не задан: будут выполнены только детерминированные шаги (таблицы и точные коды)');
    try {
      const result = await runFill({
        rows,
        plan: finalPlan,
        sources: mappedSources.map((s) => s.prepared!),
        client,
        options: { taskDescription: task, nameFallback: true, overwrite: out.overwrite, knowledge: knowledge.kb },
        signal: ctrl.signal,
        onEvent: (e) => {
          if (e.type === 'log') addLog(e.level, e.message);
          else if (e.type === 'stage') setRun((r) => ({ ...r, stage: e.stage, stageMessage: e.message }));
          else if (e.type === 'progress')
            setRun((r) => ({ ...r, progress: { ...r.progress, [e.stage]: { done: e.done, total: e.total } } }));
        },
      });
      setRun((r) => ({ ...r, status: 'done', result }));
    } catch (e) {
      if (e instanceof CancelledError) setRun((r) => ({ ...r, status: 'cancelled' }));
      else setRun((r) => ({ ...r, status: 'error', error: errorMessage(e) }));
    } finally {
      abortRef.current = null;
    }
  };

  /* ---------------- output ---------------- */

  const writeOptions: WriteOptions = { ...out, sourceNames };
  const stats = run.result && run.plan ? computeStats(run.result.results, run.plan) : [];
  const needsAiCount = stats.reduce((s, c) => s + c.needsAi, 0);
  const foundCount = stats.reduce((s, c) => s + c.high + c.medium + c.low, 0);
  const [outBusy, setOutBusy] = useState(false);

  const downloadXlsx = async () => {
    if (!run.result || !run.plan || !run.rows || target?.origin.type !== 'xlsx') return;
    setOutBusy(true);
    try {
      const res = await writeXlsx(target.origin.bytes, run.plan, run.rows, run.result.results, writeOptions);
      downloadBlob(res.bytes as BlobPart, `${target.title.replace(/\.xlsx$/i, '')} (заполнено).xlsx`, XLSX_MIME);
      const first = run.result.results
        .filter((r) => r.record && r.confidence)
        .reduce<number | null>((m, r) => (m === null || r.rowNumber < m ? r.rowNumber : m), null);
      setNotice({
        tone: res.written ? 'info' : 'warn',
        text: res.written
          ? `Записано ячеек: ${res.written} (первая — в строке ${first}). Подробности по каждой строке — на листе «Отчёт ИИ».`
          : 'Ни одна ячейка не записана: проверьте порог уверенности и отчёт.',
      });
    } catch (e) {
      setNotice({ tone: 'error', text: errorMessage(e) });
    } finally {
      setOutBusy(false);
    }
  };

  const writeGoogle = async () => {
    if (!run.result || !run.plan || !run.rows || !target) return;
    if (!googleUser && !(await signInGoogle())) return;
    setOutBusy(true);
    try {
      const res = await writeTargetGoogle(
        new GoogleApi(google.getToken),
        target,
        run.plan,
        run.rows,
        run.result.results,
        writeOptions,
      );
      setNotice({
        tone: 'info',
        text: `В Google Таблицу записано ячеек: ${res.written}. Отчёт — на листе «${res.reportSheet}».`,
      });
    } catch (e) {
      setNotice({ tone: 'error', text: `Ошибка записи в Google: ${errorMessage(e)}` });
    } finally {
      setOutBusy(false);
    }
  };

  const downloadReport = () => {
    if (!run.result || !run.plan || !run.rows) return;
    const csv = toCsv([REPORT_HEADER, ...reportRows(run.result.results, run.rows, run.plan, writeOptions)]);
    downloadBlob(csv, 'отчёт-сопоставления.csv', 'text/csv;charset=utf-8');
  };

  /* ---------------- render ---------------- */

  const running = run.status === 'running';

  return (
    <div className="page">
      <header className="topbar">
        <div>
          <h1>Заполнение таблиц по документам</h1>
          <p className="muted">
            ИИ-ассистент на Claude: находит в прайс-листах, PDF и на сайтах нужные данные и заполняет вашу таблицу
          </p>
        </div>
        <div className="row gap">
          {settings.googleClientId &&
            (googleUser ? (
              <button
                className="btn btn--ghost"
                onClick={() => {
                  google.signOut();
                  setGoogleUser(false);
                }}
              >
                Выйти из Google
              </button>
            ) : (
              <button className="btn btn--ghost" onClick={signInGoogle}>
                Войти в Google
              </button>
            ))}
          <button className="btn" onClick={() => setShowSettings(true)}>
            ⚙ Настройки{!settings.apiKey && <span className="dot" title="Не задан API-ключ" />}
          </button>
        </div>
      </header>

      {!settings.apiKey && (
        <Alert tone="warn">
          Укажите API-ключ Anthropic в{' '}
          <button className="link" onClick={() => setShowSettings(true)}>
            настройках
          </button>
          : без него работают только таблицы (Excel/Word) с точным совпадением кодов, а PDF, сайты и выбор вариантов
          услуг недоступны.
        </Alert>
      )}
      {notice && (
        <Alert tone={notice.tone}>
          <button className="link close" onClick={() => setNotice(null)} aria-label="Закрыть">
            ×
          </button>
          {notice.text}
        </Alert>
      )}

      <Card step={1} title="Таблица для заполнения" subtitle="Excel-файл (.xlsx) или ссылка на Google Таблицу">
        <div className="two-col">
          <DropZone accept=".xlsx,.xlsm" onFiles={(f) => loadTargetFile(f[0])} hint="Формат .xlsx" />
          <div className="stack">
            <label className="field">
              <span>или ссылка на Google Таблицу</span>
              <input
                placeholder="https://docs.google.com/spreadsheets/d/…"
                value={targetUrl}
                onChange={(e) => setTargetUrl(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && loadTargetGoogle()}
              />
            </label>
            <button
              className="btn"
              disabled={!targetUrl.trim() || targetBusy || !settings.googleClientId}
              onClick={loadTargetGoogle}
            >
              Открыть Google Таблицу
            </button>
            {!settings.googleClientId && (
              <small className="muted">
                Чтобы работать с Google Таблицами напрямую, задайте OAuth Client ID в настройках.
              </small>
            )}
          </div>
        </div>
        {targetBusy && <p className="muted">Чтение таблицы…</p>}
        {targetError && <Alert tone="error">{targetError}</Alert>}
        {target && plan && sheet && (
          <div className="stack">
            <div className="row gap wrap">
              <Badge tone="ok">{target.title}</Badge>
              {target.sheets.length > 1 && (
                <select value={plan.sheetName} onChange={(e) => selectSheet(e.target.value)}>
                  {target.sheets.map((s) => (
                    <option key={s.name}>{s.name}</option>
                  ))}
                </select>
              )}
              <span className="muted small">строк: {sheet.grid.rows.length}</span>
              <span className="spacer" />
              <button className="btn btn--ghost" disabled={!!aiBusy || !settings.apiKey} onClick={refinePlan}>
                {aiBusy === 'plan' ? 'ИИ анализирует…' : '✦ Уточнить структуру с помощью ИИ'}
              </button>
            </div>
            {planNote && <Alert tone="info">{planNote}</Alert>}
            <PlanEditor grid={sheet.grid} plan={plan} onChange={setPlan} />
          </div>
        )}
      </Card>

      <Card
        step={2}
        title="Суть задачи"
        subtitle="Опишите своими словами, что нужно сделать — ИИ учитывает это при сопоставлении"
      >
        <textarea rows={3} value={task} onChange={(e) => setTask(e.target.value)} />
      </Card>

      <Card
        step={3}
        title="Источники данных"
        subtitle="Файлы (PDF, Excel, Word, CSV, HTML) и ссылки на сайты или Google Документы/Таблицы/Диск"
        aside={
          sources.some((s) => s.status === 'ready' && s.column === null) && (
            <button className="btn btn--ghost" disabled={!!aiBusy || !settings.apiKey || !plan} onClick={mapWithAi}>
              {aiBusy === 'map' ? 'ИИ определяет…' : '✦ Определить столбцы с помощью ИИ'}
            </button>
          )
        }
      >
        <div className="two-col">
          <DropZone
            accept=".pdf,.xlsx,.xlsm,.docx,.csv,.html,.htm,.txt"
            multiple
            onFiles={(files) =>
              addSources(files.map((file) => ({ id: newId(), name: file.name, origin: { type: 'file', file } })))
            }
            hint="PDF, XLSX, DOCX, CSV, HTML, TXT — можно несколько"
          />
          <div className="stack">
            <label className="field">
              <span>Ссылка на страницу или документ</span>
              <input
                placeholder="https://elizahospital.ru/paid-services/"
                value={sourceUrl}
                onChange={(e) => setSourceUrl(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && addUrl()}
              />
            </label>
            <button className="btn" disabled={!sourceUrl.trim()} onClick={addUrl}>
              Добавить ссылку
            </button>
            <small className="muted">Страницы сайтов загружаются через Claude (нужен API-ключ).</small>
          </div>
        </div>

        {sources.length > 0 && (
          <table className="table sources">
            <thead>
              <tr>
                <th>Источник</th>
                <th>Статус</th>
                <th>Заполняет столбец</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {sources.map((s) => (
                <tr key={s.input.id}>
                  <td className="ellipsis" title={s.input.name}>
                    {s.input.origin.type === 'url' ? '🔗 ' : '📄 '}
                    {s.input.name}
                  </td>
                  <td>
                    {s.status === 'loading' && <Badge tone="info">загрузка…</Badge>}
                    {s.status === 'ready' && (
                      <Badge tone="ok" title={s.prepared?.parsed?.title}>
                        {s.prepared?.parsed?.kind.toUpperCase()}
                        {s.prepared?.parsed && !['xlsx', 'csv', 'docx'].includes(s.prepared.parsed.kind)
                          ? ` · ${s.prepared.parsed.textChunks.length + s.prepared.parsed.imageChunks.length} фрагм. для ИИ`
                          : ''}
                      </Badge>
                    )}
                    {s.status === 'error' && (
                      <span className="error-text" title={s.prepared?.error}>
                        <Badge tone="error">ошибка</Badge> <span className="small">{s.prepared?.error}</span>
                      </span>
                    )}
                  </td>
                  <td>
                    <select
                      disabled={s.status !== 'ready' || !plan}
                      value={s.column ?? ''}
                      onChange={(e) =>
                        setSources((list) =>
                          list.map((x) =>
                            x.input.id === s.input.id
                              ? {
                                  ...x,
                                  column: e.target.value === '' ? null : Number(e.target.value),
                                  mappedBy: 'user',
                                }
                              : x,
                          ),
                        )
                      }
                    >
                      <option value="">— не использовать —</option>
                      {plan?.fillColumns.map((c) => (
                        <option key={c.index} value={c.index}>
                          {c.header}
                        </option>
                      ))}
                    </select>
                    {s.mappedBy && s.mappedBy !== 'user' && (
                      <span className="muted small"> {s.mappedBy === 'ai' ? 'ИИ' : 'авто'}</span>
                    )}
                  </td>
                  <td className="nowrap">
                    {s.status === 'error' && (
                      <button
                        className="btn btn--ghost btn--sm"
                        onClick={() => {
                          setSources((list) =>
                            list.map((x) => (x.input.id === s.input.id ? { ...x, status: 'loading' } : x)),
                          );
                          void loadOne(s);
                        }}
                      >
                        Повторить
                      </button>
                    )}
                    <button
                      className="btn btn--ghost btn--sm"
                      aria-label="Удалить"
                      onClick={() => setSources((list) => list.filter((x) => x.input.id !== s.input.id))}
                    >
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card
        step={4}
        title="Запуск"
        subtitle="Обработанные фрагменты кэшируются: при сбое повторный запуск продолжит с места остановки"
      >
        {!settings.apiKey && mappedSources.length > 0 && (
          <Alert tone="warn">
            API-ключ не задан: будут заполнены только ячейки с однозначным совпадением кода (обычно 10–15%).
            {needsAi ? ' PDF и веб-страницы без ключа не обрабатываются.' : ''} Приёмы врачей и другие услуги с
            несколькими вариантами останутся пустыми.
          </Alert>
        )}
        <div className="row gap wrap">
          <button className="btn btn--primary btn--lg" disabled={running || blockers.length > 0} onClick={start}>
            {running ? 'Выполняется…' : run.status === 'done' ? 'Запустить заново' : 'Заполнить таблицу'}
          </button>
          {running && (
            <button className="btn btn--danger" onClick={() => abortRef.current?.abort()}>
              Остановить
            </button>
          )}
          {blockers.length > 0 && !running && <span className="muted">Чтобы начать: {blockers.join(', ')}</span>}
        </div>

        {run.status !== 'idle' && (
          <div className="stack run">
            {run.stageMessage && <strong>{run.stageMessage}</strong>}
            {run.progress.extract && run.progress.extract.total > 0 && (
              <Progress label="Чтение документов ИИ" {...run.progress.extract} />
            )}
            {run.progress.match && run.progress.match.total > 0 && (
              <Progress label="Сопоставление услуг ИИ" {...run.progress.match} />
            )}
            {run.usage && (
              <div className="muted small">
                Запросов к Claude: {run.usage.requests} · токенов: {run.usage.inputTokens.toLocaleString('ru-RU')} вход
                / {run.usage.outputTokens.toLocaleString('ru-RU')} выход · взято из кэша: {run.usage.cachedHits}
              </div>
            )}
            {run.status === 'error' && <Alert tone="error">{run.error}</Alert>}
            {run.status === 'cancelled' && (
              <Alert tone="warn">
                Остановлено. Уже обработанные фрагменты сохранены — повторный запуск их не пересчитывает.
              </Alert>
            )}
            <details open={run.status !== 'done'}>
              <summary>Журнал ({run.logs.length})</summary>
              <div className="log">
                {run.logs.map((l, i) => (
                  <div key={i} className={`log__line log__line--${l.level}`}>
                    <span className="muted">{l.at}</span> {l.message}
                  </div>
                ))}
              </div>
            </details>
          </div>
        )}
      </Card>

      {run.status === 'done' && run.result && run.plan && run.rows && (
        <Card step={5} title="Результат" subtitle="Проверьте найденные значения и сохраните результат">
          {needsAiCount > 0 && (
            <Alert tone="warn">
              <strong>{needsAiCount.toLocaleString('ru-RU')} ячеек не заполнено, потому что не задан API-ключ.</strong>{' '}
              Для них у больницы несколько вариантов услуги под одним кодом (обычный врач, зав. отделением, стационар и
              т.п.) или нет точного кода — выбрать правильный вариант может только ИИ. Сейчас заполнено{' '}
              {foundCount.toLocaleString('ru-RU')} ячеек с однозначным совпадением. Укажите ключ в{' '}
              <button className="link" onClick={() => setShowSettings(true)}>
                настройках
              </button>{' '}
              и запустите заново — уже найденное пересчитываться не будет.
            </Alert>
          )}
          {run.result.warnings.length > 0 && (
            <Alert tone="warn">
              {run.result.warnings.map((w, i) => (
                <div key={i}>{w}</div>
              ))}
            </Alert>
          )}
          <div className="row gap wrap toolbar">
            <label className="field inline">
              <span>Записывать с уверенностью от</span>
              <select
                value={out.minConfidence}
                onChange={(e) => setOut({ ...out, minConfidence: e.target.value as Confidence })}
              >
                <option value="high">высокой</option>
                <option value="medium">средней</option>
                <option value="low">низкой</option>
              </select>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={out.overwrite}
                onChange={(e) => setOut({ ...out, overwrite: e.target.checked })}
              />
              перезаписывать заполненные ячейки
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={out.addNotes}
                onChange={(e) => setOut({ ...out, addNotes: e.target.checked })}
              />
              примечания с источником
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={out.highlight}
                onChange={(e) => setOut({ ...out, highlight: e.target.checked })}
              />
              подсветка по уверенности
            </label>
          </div>
          <div className="row gap wrap">
            {target?.origin.type === 'xlsx' && (
              <button className="btn btn--primary" disabled={outBusy} onClick={downloadXlsx}>
                ⬇ Скачать заполненный Excel
              </button>
            )}
            {target?.origin.type === 'google' && (
              <button className="btn btn--primary" disabled={outBusy} onClick={writeGoogle}>
                Записать в Google Таблицу
              </button>
            )}
            <button className="btn" onClick={downloadReport}>
              Отчёт о сопоставлении (CSV)
            </button>
          </div>
          <ResultsView
            plan={run.plan}
            rows={run.rows}
            results={run.result.results}
            stats={stats}
            minConfidence={out.minConfidence}
            overwrite={out.overwrite}
            sourceNames={sourceNames}
          />
        </Card>
      )}

      <KnowledgePanel
        kb={knowledge.kb}
        builtIn={knowledge.builtIn}
        onChange={async (kb) => {
          await saveKnowledge(kb);
          setKnowledge((k) => ({ ...k, kb }));
        }}
        onClear={async () => {
          await clearKnowledge();
          setKnowledge(await loadKnowledge());
        }}
      />

      <footer className="muted small footer">
        Файлы обрабатываются в вашем браузере и передаются только в API Anthropic (и Google — при работе с Google
        Таблицами).
      </footer>

      {showSettings && (
        <SettingsPanel
          settings={settings}
          onChange={setSettings}
          onClose={() => setShowSettings(false)}
          onClearCache={() => store.clear()}
        />
      )}
    </div>
  );
}
