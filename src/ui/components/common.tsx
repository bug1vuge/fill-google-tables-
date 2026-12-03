import { Component, useRef, useState, type ReactNode } from 'react';

export function Card(props: {
  step?: number;
  title: string;
  subtitle?: string;
  children: ReactNode;
  aside?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <section className={`card${props.disabled ? ' card--disabled' : ''}`}>
      <header className="card__head">
        {props.step !== undefined && <span className="card__step">{props.step}</span>}
        <div className="card__titles">
          <h2>{props.title}</h2>
          {props.subtitle && <p className="muted">{props.subtitle}</p>}
        </div>
        {props.aside && <div className="card__aside">{props.aside}</div>}
      </header>
      <div className="card__body">{props.children}</div>
    </section>
  );
}

export function DropZone(props: {
  accept: string;
  multiple?: boolean;
  onFiles: (files: File[]) => void;
  hint: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  return (
    <div
      className={`dropzone${over ? ' dropzone--over' : ''}`}
      role="button"
      tabIndex={0}
      onClick={() => input.current?.click()}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && input.current?.click()}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const files = [...e.dataTransfer.files];
        if (files.length) props.onFiles(props.multiple ? files : files.slice(0, 1));
      }}
    >
      <input
        ref={input}
        type="file"
        hidden
        accept={props.accept}
        multiple={props.multiple}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          if (files.length) props.onFiles(files);
          e.target.value = '';
        }}
      />
      <strong>Перетащите {props.multiple ? 'файлы' : 'файл'} сюда</strong> или нажмите, чтобы выбрать
      <div className="muted small">{props.hint}</div>
    </div>
  );
}

export function Progress(props: { done: number; total: number; label: string }) {
  const pct = props.total ? Math.round((props.done / props.total) * 100) : 0;
  return (
    <div className="progress">
      <div className="progress__label">
        <span>{props.label}</span>
        <span className="muted">
          {props.done} / {props.total} ({pct}%)
        </span>
      </div>
      <div className="progress__track">
        <div className="progress__bar" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function Badge(props: {
  tone: 'ok' | 'warn' | 'error' | 'info' | 'muted';
  children: ReactNode;
  title?: string;
}) {
  return (
    <span className={`badge badge--${props.tone}`} title={props.title}>
      {props.children}
    </span>
  );
}

export function Alert(props: { tone: 'error' | 'warn' | 'info'; children: ReactNode }) {
  return <div className={`alert alert--${props.tone}`}>{props.children}</div>;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override render() {
    if (this.state.error)
      return (
        <div className="page">
          <Alert tone="error">
            <strong>В интерфейсе произошла ошибка.</strong> Промежуточные результаты ИИ сохранены в кэше браузера —
            после перезагрузки повторный запуск продолжит работу без повторной оплаты уже обработанных фрагментов.
            <pre className="small">{this.state.error.message}</pre>
            <button className="btn" onClick={() => location.reload()}>
              Перезагрузить
            </button>
          </Alert>
        </div>
      );
    return this.props.children;
  }
}
