import { useMemo, useState } from 'react';
import type { ColumnStats } from '../../core/pipeline';
import { CONF_LABEL, shouldWrite } from '../../core/target/target';
import type { Confidence, MatchResult, TargetPlan, TargetRow } from '../../core/types';

type Filter = 'all' | 'found' | 'check' | 'missing';
const PAGE = 100;

export function ResultsView(props: {
  plan: TargetPlan;
  rows: TargetRow[];
  results: MatchResult[];
  stats: ColumnStats[];
  minConfidence: Confidence;
  overwrite: boolean;
  sourceNames: Record<string, string>;
}) {
  const [filter, setFilter] = useState<Filter>('found');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);

  const byCell = useMemo(() => {
    const m = new Map<string, MatchResult>();
    for (const r of props.results) m.set(`${r.rowNumber}:${r.columnIndex}`, r);
    return m;
  }, [props.results]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return props.rows.filter((row) => {
      if (q && !`${row.rawCode ?? ''} ${row.name}`.toLowerCase().includes(q)) return false;
      const cells = props.plan.fillColumns.map((c) => byCell.get(`${row.rowNumber}:${c.index}`));
      switch (filter) {
        case 'found':
          return cells.some((c) => c?.record);
        case 'check':
          return cells.some((c) => c?.record && (c.confidence !== 'high' || c.review));
        case 'missing':
          return cells.every((c) => !c?.record);
        default:
          return true;
      }
    });
  }, [props.rows, props.plan, byCell, filter, query]);

  const pages = Math.max(1, Math.ceil(visible.length / PAGE));
  const current = Math.min(page, pages - 1);

  return (
    <div>
      <table className="table stats">
        <thead>
          <tr>
            <th>Столбец</th>
            <th className="num">Высокая</th>
            <th className="num">Средняя</th>
            <th className="num">Низкая</th>
            <th className="num">Не найдено</th>
            <th className="num">Нужен ИИ</th>
            <th className="num">Ошибки</th>
          </tr>
        </thead>
        <tbody>
          {props.stats.map((s) => (
            <tr key={s.columnIndex}>
              <td>{s.header}</td>
              <td className="num conf-high">{s.high}</td>
              <td className="num conf-medium">{s.medium}</td>
              <td className="num conf-low">{s.low}</td>
              <td className="num">{s.none}</td>
              <td className="num">{s.needsAi}</td>
              <td className="num">{s.errors}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="row gap wrap toolbar">
        <div className="segmented">
          {(
            [
              ['found', 'С найденными ценами'],
              ['check', 'Требуют проверки'],
              ['missing', 'Ничего не найдено'],
              ['all', 'Все строки'],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              className={filter === k ? 'on' : ''}
              onClick={() => {
                setFilter(k);
                setPage(0);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          className="search"
          placeholder="Поиск по коду или названию"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
        />
        <span className="muted small">{visible.length} строк</span>
      </div>

      <div className="table-wrap tall">
        <table className="table results">
          <thead>
            <tr>
              <th>Стр.</th>
              <th>Код</th>
              <th>Наименование</th>
              {props.plan.fillColumns.map((c) => (
                <th key={c.index} className="num">
                  {c.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.slice(current * PAGE, (current + 1) * PAGE).map((row) => (
              <tr key={row.rowNumber}>
                <td className="muted">{row.rowNumber}</td>
                <td className="nowrap">{row.rawCode}</td>
                <td>{row.name}</td>
                {props.plan.fillColumns.map((c) => {
                  const r = byCell.get(`${row.rowNumber}:${c.index}`);
                  if (!r?.record)
                    return (
                      <td key={c.index} className="num muted" title={r?.reason}>
                        {r?.method === 'error' ? '⚠' : r?.method === 'needs-ai' ? 'ИИ' : '—'}
                      </td>
                    );
                  const willWrite = shouldWrite(r, row.existing[c.index] ?? null, props);
                  return (
                    <td
                      key={c.index}
                      className={`num conf-${r.confidence}${willWrite ? '' : ' not-written'}`}
                      title={[
                        `${props.sourceNames[r.record.sourceId] ?? ''} ${r.record.location ?? ''}`,
                        `${r.record.rawCode ?? ''} ${r.record.name}`,
                        `Уверенность: ${r.confidence ? CONF_LABEL[r.confidence] : ''}`,
                        r.review ? `⚠ Проверить: ${r.review}` : '',
                        r.reason,
                        willWrite ? '' : 'Не будет записано (порог уверенности или ячейка уже заполнена)',
                      ]
                        .filter(Boolean)
                        .join('\n')}
                    >
                      {r.record.price?.toLocaleString('ru-RU')}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="row gap pager">
          <button className="btn btn--ghost" disabled={current === 0} onClick={() => setPage(current - 1)}>
            ←
          </button>
          <span className="muted">
            {current + 1} / {pages}
          </span>
          <button className="btn btn--ghost" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>
            →
          </button>
        </div>
      )}
      <p className="muted small">
        Наведите на цену, чтобы увидеть, откуда она взята и почему. Цвет: зелёный — высокая уверенность, жёлтый —
        средняя, оранжевый — низкая; бледные значения не будут записаны.
      </p>
    </div>
  );
}
