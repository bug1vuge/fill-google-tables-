import { useState } from 'react';
import { ClaudeClient } from '../../core/llm/client';
import { MemoryStore } from '../../core/util/cache';
import { errorMessage } from '../../core/util/errors';
import { BUILT_IN_KEY, type AppSettings } from '../lib/settings';
import { Alert } from './common';

export function SettingsPanel(props: {
  settings: AppSettings;
  onChange: (s: AppSettings) => void;
  onClose: () => void;
  onClearCache: () => Promise<void>;
}) {
  const [s, setS] = useState(props.settings);
  const [check, setCheck] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const verify = async () => {
    setBusy(true);
    setCheck(null);
    try {
      const client = new ClaudeClient(
        { apiKey: s.apiKey, baseURL: s.baseURL, models: s.models, maxConcurrency: 1 },
        new MemoryStore(),
      );
      const list = await client.listModels().catch(() => [] as string[]);
      setModels(list);
      const missing = Object.values(s.models).filter((m) => list.length && !list.includes(m));
      for (const m of new Set(Object.values(s.models))) await client.ping(m);
      setCheck({
        tone: 'info',
        text: `Ключ работает. ${missing.length ? `Внимание: модели ${missing.join(', ')} нет в списке, но запрос прошёл.` : 'Модели доступны.'}`,
      });
    } catch (e) {
      setCheck({ tone: 'error', text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const modelInput = (key: keyof AppSettings['models'], label: string, hint: string) => (
    <label className="field">
      <span>{label}</span>
      <input
        list="model-list"
        value={s.models[key]}
        onChange={(e) => setS({ ...s, models: { ...s.models, [key]: e.target.value.trim() } })}
      />
      <small className="muted">{hint}</small>
    </label>
  );

  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label="Настройки">
      <div className="modal__box">
        <h2>Настройки</h2>
        {BUILT_IN_KEY ? (
          <Alert tone="info">
            API-ключ Anthropic встроен в сервис администратором — вводить его не нужно. Нажмите «Проверить ключ», чтобы
            убедиться, что он работает.
          </Alert>
        ) : (
          <>
            <label className="field">
              <span>API-ключ Anthropic (Claude)</span>
              <input
                type="password"
                autoComplete="off"
                placeholder="sk-ant-..."
                value={s.apiKey}
                onChange={(e) => setS({ ...s, apiKey: e.target.value.trim() })}
              />
              <small className="muted">
                Ключ хранится только в этом браузере и отправляется напрямую в API Anthropic. Получить:{' '}
                <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">
                  console.anthropic.com
                </a>
              </small>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={s.rememberKey}
                onChange={(e) => setS({ ...s, rememberKey: e.target.checked })}
              />
              Запомнить ключ на этом компьютере (иначе — до закрытия вкладки)
            </label>
          </>
        )}

        <details>
          <summary>Модели и производительность</summary>
          <datalist id="model-list">
            {models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          {modelInput('extract', 'Модель для чтения документов', 'Много однотипной работы — подойдёт быстрая модель')}
          {modelInput(
            'match',
            'Модель для сопоставления услуг',
            'По умолчанию claude-haiku-5-5 (~$1 за полный прогон). claude-sonnet-5-5 точнее на вариантах услуг, но примерно в 10–20 раз дороже',
          )}
          {modelInput(
            'verify',
            'Модель для перепроверки сомнительных совпадений',
            'Проверяет только «средние» совпадения. claude-sonnet-5-5 здесь заметно повышает точность и добавляет примерно $0,5–1 к полному прогону',
          )}
          {modelInput('plan', 'Модель для анализа структуры', 'Несколько коротких запросов')}
          <label className="field">
            <span>Параллельных запросов к Claude</span>
            <input
              type="number"
              min={1}
              max={16}
              value={s.concurrency}
              onChange={(e) => setS({ ...s, concurrency: Math.max(1, Math.min(16, Number(e.target.value) || 1)) })}
            />
            <small className="muted">Уменьшите при ошибках 429 (лимит запросов)</small>
          </label>
          <label className="field">
            <span>Адрес API (необязательно)</span>
            <input
              placeholder="https://api.anthropic.com"
              value={s.baseURL}
              onChange={(e) => setS({ ...s, baseURL: e.target.value.trim() })}
            />
            <small className="muted">Для корпоративного прокси/шлюза, совместимого с API Anthropic</small>
          </label>
        </details>

        <details>
          <summary>Google Таблицы</summary>
          <label className="field">
            <span>Google OAuth Client ID</span>
            <input
              placeholder="xxxx.apps.googleusercontent.com"
              value={s.googleClientId}
              onChange={(e) => setS({ ...s, googleClientId: e.target.value.trim() })}
            />
            <small className="muted">Нужен для чтения и записи Google Таблиц. Инструкция — в README репозитория.</small>
          </label>
        </details>

        {check && <Alert tone={check.tone}>{check.text}</Alert>}
        <div className="row gap">
          <button className="btn" disabled={!s.apiKey || busy} onClick={verify}>
            {busy ? 'Проверка…' : 'Проверить ключ'}
          </button>
          <button
            className="btn btn--ghost"
            onClick={async () => {
              await props.onClearCache();
              setCheck({ tone: 'info', text: 'Кэш результатов ИИ очищен' });
            }}
          >
            Очистить кэш
          </button>
          <span className="spacer" />
          <button className="btn btn--ghost" onClick={props.onClose}>
            Отмена
          </button>
          <button
            className="btn btn--primary"
            onClick={() => {
              props.onChange(s);
              props.onClose();
            }}
          >
            Сохранить
          </button>
        </div>
      </div>
    </div>
  );
}
