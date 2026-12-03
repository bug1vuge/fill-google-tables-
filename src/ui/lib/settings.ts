import { DEFAULT_MODELS } from '../../core/llm/client';

export interface AppSettings {
  apiKey: string;
  rememberKey: boolean;
  baseURL: string;
  models: { extract: string; match: string; plan: string };
  concurrency: number;
  googleClientId: string;
}

const KEY = 'fgt.settings.v1';
const SECRET = 'fgt.apiKey.v1';

export const defaultSettings = (): AppSettings => ({
  apiKey: '',
  rememberKey: false,
  baseURL: '',
  models: { ...DEFAULT_MODELS },
  concurrency: 4,
  googleClientId: (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) ?? '',
});

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

export function loadSettings(): AppSettings {
  const base = defaultSettings();
  const stored = safe(() => JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<AppSettings>, {});
  const apiKey = safe(() => localStorage.getItem(SECRET) ?? sessionStorage.getItem(SECRET) ?? '', '');
  return {
    ...base,
    ...stored,
    models: { ...base.models, ...(stored.models ?? {}) },
    googleClientId: stored.googleClientId || base.googleClientId,
    apiKey,
  };
}

/** The API key lives in localStorage only when the user opts in; otherwise in sessionStorage. */
export function saveSettings(s: AppSettings): void {
  safe(() => {
    const { apiKey, ...rest } = s;
    localStorage.setItem(KEY, JSON.stringify(rest));
    if (s.rememberKey) {
      localStorage.setItem(SECRET, apiKey);
      sessionStorage.removeItem(SECRET);
    } else {
      sessionStorage.setItem(SECRET, apiKey);
      localStorage.removeItem(SECRET);
    }
  }, undefined);
}
