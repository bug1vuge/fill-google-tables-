import { DEFAULT_MODELS } from '../../core/llm/client';

export interface AppSettings {
  apiKey: string;
  rememberKey: boolean;
  baseURL: string;
  models: { extract: string; match: string; plan: string; verify: string };
  concurrency: number;
  googleClientId: string;
}

/**
 * Key injected at build time from the ANTHROPIC_API_KEY repository secret
 * (demo deployments). It ends up in the public JS bundle, so use a key with a
 * small prepaid balance and revoke it after the demo. When set, the key field
 * is hidden and the key is never written to browser storage.
 */
export const BUILT_IN_KEY = String(import.meta.env.VITE_ANTHROPIC_API_KEY ?? '').trim();

const KEY = 'fgt.settings.v2';
/** v1 stored Sonnet as the default matching model; its model choice is not carried over. */
const LEGACY_KEYS = ['fgt.settings.v1'];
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
  let stored = safe(() => JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<AppSettings> | null, null);
  if (!stored) {
    const legacy = safe(() => {
      for (const k of LEGACY_KEYS) {
        const v = localStorage.getItem(k);
        if (v) return JSON.parse(v) as Partial<AppSettings>;
      }
      return null;
    }, null);
    stored = legacy ? { ...legacy, models: undefined } : {};
  }
  const apiKey = BUILT_IN_KEY || safe(() => localStorage.getItem(SECRET) ?? sessionStorage.getItem(SECRET) ?? '', '');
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
    if (BUILT_IN_KEY) return;
    if (s.rememberKey) {
      localStorage.setItem(SECRET, apiKey);
      sessionStorage.removeItem(SECRET);
    } else {
      sessionStorage.setItem(SECRET, apiKey);
      localStorage.removeItem(SECRET);
    }
  }, undefined);
}
