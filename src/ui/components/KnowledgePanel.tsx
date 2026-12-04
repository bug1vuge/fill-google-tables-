import { useState } from 'react';
import { KnowledgeBase, learnFromReviewedWorkbook, type LearnSummary } from '../../core/knowledge';
import { goldToKnowledge, importReviewedComparison } from '../../core/evaluation';
import { errorMessage } from '../../core/util/errors';
import { downloadBlob } from '../lib/browser';
import { Alert, Card, DropZone } from './common';

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '—');

/**
 * "Обучение": a person marks the report («Верно? да/нет»), uploads it here and
 * the decisions become a knowledge base used by every following run.
 */
export function KnowledgePanel(props: {
  kb: KnowledgeBase;
  builtIn: number;
  onChange: (kb: KnowledgeBase) => Promise<void>;
  onClear: () => Promise<void>;
}) {
  const [summary, setSummary] = useState<(LearnSummary & { added: number; updated: number }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState<string | null>(null);

  const learn = async (file: File) => {
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const res = await learnFromReviewedWorkbook(bytes);
      if (res.reviewed === 0) {
        // A comparison review in another format ("Спорные клетки": hospital, service, two
        // candidate prices and a verdict) is also accepted.
        const items = await importReviewedComparison(bytes);
        if (items.length) {
          const entries = goldToKnowledge(items);
          const kb = new KnowledgeBase(props.kb.entries());
          const changes = kb.addAll(entries);
          await props.onChange(kb);
          setSummary(null);
          setInfo(
            `Загружена внешняя проверка: ${items.length} ячеек с вердиктами → ${changes.added + changes.updated} решений в базе (подтверждённые варианты и отклонённые).`,
          );
          return;
        }
        setError(
          'В файле не найдено отмеченных строк. Откройте лист «К проверке» или «Отчёт ИИ», поставьте «да» или «нет» в столбце «Верно?» и загрузите файл снова.',
        );
        return;
      }
      const kb = new KnowledgeBase(props.kb.entries());
      const changes = kb.addAll(res.entries);
      await props.onChange(kb);
      setSummary({ ...res, ...changes });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const importJson = async (file: File) => {
    setError(null);
    try {
      const incoming = KnowledgeBase.fromFile(JSON.parse(await file.text()));
      const kb = new KnowledgeBase(props.kb.entries());
      const changes = kb.addAll(incoming.entries());
      await props.onChange(kb);
      setSummary(null);
      setError(null);
      setInfo(`Импортировано решений: ${changes.added + changes.updated}`);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <Card
      title="Обучение на проверенных данных"
      subtitle="Чем больше решений подтвердит сотрудник, тем точнее следующие прогоны"
      aside={<span className="badge badge--ok">в базе: {props.kb.size.toLocaleString('ru-RU')}</span>}
    >
      <ol className="small steps">
        <li>
          Скачайте заполненный Excel, откройте лист <b>«К проверке»</b> (или «Отчёт ИИ» — для любых строк).
        </li>
        <li>
          В столбце <b>«Верно? (да/нет)»</b> отметьте каждую строку. Если «нет» и вы знаете правильную услугу — впишите
          её код в столбец <b>«Правильный код»</b>, а если у больницы такой услуги нет — напишите «нет услуги».
        </li>
        <li>Загрузите файл сюда. Решения сохранятся и будут применяться при следующих запусках.</li>
      </ol>
      <DropZone accept=".xlsx" onFiles={(f) => learn(f[0])} hint="Проверенный файл .xlsx с отметками «Верно?»" />
      {busy && <p className="muted">Чтение отметок…</p>}
      {error && <Alert tone="error">{error}</Alert>}
      {info && <Alert tone="info">{info}</Alert>}
      {summary && (
        <Alert tone="info">
          <div>
            Проверено строк: <b>{summary.reviewed}</b>, из них верно: <b>{summary.correct}</b> (
            {pct(summary.correct, summary.reviewed)}). Добавлено решений в базу: {summary.added}, обновлено:{' '}
            {summary.updated}.
          </div>
          <div className="small">
            Точность по уровням уверенности:{' '}
            {Object.entries(summary.byConfidence)
              .map(([k, v]) => `${k} — ${pct(v.correct, v.correct + v.wrong)} (${v.correct + v.wrong})`)
              .join('; ')}
          </div>
        </Alert>
      )}
      <div className="row gap wrap">
        <button
          className="btn"
          disabled={props.kb.size === 0}
          onClick={() => downloadBlob(JSON.stringify(props.kb.toFile(), null, 1), 'knowledge.json', 'application/json')}
        >
          Скачать базу знаний
        </button>
        <label className="btn">
          Загрузить базу знаний
          <input
            type="file"
            accept=".json"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void importJson(f);
              e.target.value = '';
            }}
          />
        </label>
        <button
          className="btn btn--ghost"
          disabled={props.kb.size === 0}
          onClick={async () => {
            if (confirm('Удалить все сохранённые на этом компьютере решения?')) {
              await props.onClear();
              setSummary(null);
            }
          }}
        >
          Очистить
        </button>
      </div>
      <p className="muted small">
        База хранится в этом браузере. Чтобы она работала на других компьютерах, скачайте её и загрузите там — или
        положите файл <code>knowledge.json</code> в папку <code>public</code> репозитория: он подключится для всех
        автоматически.
        {props.builtIn > 0 && ` Встроенных решений: ${props.builtIn}.`}
      </p>
    </Card>
  );
}
