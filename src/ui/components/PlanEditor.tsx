import { columnLetter } from '../../core/google';
import type { Grid, TargetPlan } from '../../core/types';

const cellText = (v: unknown) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim());

export function PlanEditor(props: { grid: Grid; plan: TargetPlan; onChange: (p: TargetPlan) => void }) {
  const { grid, plan } = props;
  const header = grid.rows[plan.headerRow - 1] ?? [];
  const width = Math.max(header.length, ...grid.rows.slice(0, 30).map((r) => r.length));
  const columns = Array.from({ length: width }, (_, i) => ({
    index: i,
    label: `${columnLetter(i)} — ${cellText(header[i]) || '(без заголовка)'}`,
    header: cellText(header[i]) || columnLetter(i),
  }));
  const isFill = (i: number) => plan.fillColumns.some((c) => c.index === i);

  const toggleFill = (i: number) => {
    const fillColumns = isFill(i)
      ? plan.fillColumns.filter((c) => c.index !== i)
      : [...plan.fillColumns, { index: i, header: columns[i].header }].sort((a, b) => a.index - b.index);
    const mapping = Object.fromEntries(fillColumns.map((c) => [c.index, plan.mapping[c.index] ?? []]));
    props.onChange({ ...plan, fillColumns, mapping });
  };

  const preview = grid.rows.slice(plan.headerRow, plan.headerRow + 4);

  return (
    <div className="plan">
      <div className="grid3">
        <label className="field">
          <span>Строка заголовков</span>
          <input
            type="number"
            min={1}
            max={grid.rows.length}
            value={plan.headerRow}
            onChange={(e) => {
              const headerRow = Math.max(1, Math.min(grid.rows.length, Number(e.target.value) || 1));
              const h = grid.rows[headerRow - 1] ?? [];
              props.onChange({
                ...plan,
                headerRow,
                fillColumns: plan.fillColumns.map((c) => ({
                  ...c,
                  header: cellText(h[c.index]) || columnLetter(c.index),
                })),
              });
            }}
          />
        </label>
        <label className="field">
          <span>Код услуги (номенклатура)</span>
          <select
            value={plan.codeColumn ?? ''}
            onChange={(e) =>
              props.onChange({ ...plan, codeColumn: e.target.value === '' ? null : Number(e.target.value) })
            }
          >
            <option value="">— нет —</option>
            {columns.map((c) => (
              <option key={c.index} value={c.index}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Наименование услуги</span>
          <select
            value={plan.nameColumn}
            onChange={(e) => props.onChange({ ...plan, nameColumn: Number(e.target.value) })}
          >
            {columns.map((c) => (
              <option key={c.index} value={c.index}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label className="field">
        <span>Наша цена (для контроля: расхождение в 4+ раза помечается «к проверке»)</span>
        <select
          value={plan.priceColumn ?? ''}
          onChange={(e) =>
            props.onChange({ ...plan, priceColumn: e.target.value === '' ? null : Number(e.target.value) })
          }
        >
          <option value="">— нет —</option>
          {columns
            .filter((c) => !isFill(c.index))
            .map((c) => (
              <option key={c.index} value={c.index}>
                {c.label}
              </option>
            ))}
        </select>
      </label>

      <div className="field">
        <span>Столбцы, которые нужно заполнить</span>
        <div className="chips">
          {columns
            .filter((c) => c.index !== plan.codeColumn && c.index !== plan.nameColumn)
            .map((c) => (
              <label key={c.index} className={`chip${isFill(c.index) ? ' chip--on' : ''}`}>
                <input type="checkbox" checked={isFill(c.index)} onChange={() => toggleFill(c.index)} />
                {c.label}
              </label>
            ))}
        </div>
      </div>

      <div className="table-wrap">
        <table className="table table--compact">
          <thead>
            <tr>
              <th>#</th>
              {columns.map((c) => (
                <th
                  key={c.index}
                  className={
                    c.index === plan.codeColumn
                      ? 'col-code'
                      : c.index === plan.nameColumn
                        ? 'col-name'
                        : isFill(c.index)
                          ? 'col-fill'
                          : ''
                  }
                >
                  {columnLetter(c.index)}
                  <div className="small">{cellText(header[c.index]).slice(0, 30)}</div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.map((r, i) => (
              <tr key={i}>
                <td className="muted">{plan.headerRow + i + 1}</td>
                {columns.map((c) => (
                  <td key={c.index}>{cellText(r[c.index]).slice(0, 60)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
