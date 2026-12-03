/**
 * Google sign-in via Google Identity Services (token model, no backend needed).
 * Scopes: read/write Sheets and read-only Drive (to download linked files).
 */

const SCOPES = ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/drive.readonly'].join(
  ' ',
);

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface TokenClient {
  requestAccessToken(o?: { prompt?: string }): void;
}

declare global {
  interface Window {
    google?: {
      accounts: {
        oauth2: {
          initTokenClient(cfg: {
            client_id: string;
            scope: string;
            callback: (r: TokenResponse) => void;
            error_callback?: (e: { type: string; message?: string }) => void;
          }): TokenClient;
          revoke(token: string, cb?: () => void): void;
        };
      };
    };
  }
}

let scriptPromise: Promise<void> | null = null;

function loadScript(): Promise<void> {
  scriptPromise ??= new Promise<void>((resolve, reject) => {
    if (window.google?.accounts) return resolve();
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      scriptPromise = null;
      reject(new Error('Не удалось загрузить скрипт авторизации Google'));
    };
    document.head.appendChild(s);
  });
  return scriptPromise;
}

export class GoogleAuth {
  private token: { value: string; expiresAt: number } | null = null;
  private client: TokenClient | null = null;
  private pending: { resolve: (t: string) => void; reject: (e: Error) => void } | null = null;

  constructor(private clientId: string) {}

  get signedIn(): boolean {
    return !!this.token && this.token.expiresAt > Date.now();
  }

  private async init(): Promise<TokenClient> {
    if (this.client) return this.client;
    if (!this.clientId) throw new Error('Не задан Google OAuth Client ID (см. README → «Google Таблицы»)');
    await loadScript();
    this.client = window.google!.accounts.oauth2.initTokenClient({
      client_id: this.clientId,
      scope: SCOPES,
      callback: (r) => {
        const p = this.pending;
        this.pending = null;
        if (r.error || !r.access_token) {
          p?.reject(new Error(r.error_description ?? r.error ?? 'Авторизация Google отклонена'));
          return;
        }
        this.token = { value: r.access_token, expiresAt: Date.now() + ((r.expires_in ?? 3600) - 120) * 1000 };
        p?.resolve(r.access_token);
      },
      error_callback: (e) => {
        const p = this.pending;
        this.pending = null;
        p?.reject(new Error(e.type === 'popup_closed' ? 'Окно входа Google закрыто' : (e.message ?? e.type)));
      },
    });
    return this.client;
  }

  /** Must be called from a user gesture (click) the first time – browsers block popups otherwise. */
  async signIn(): Promise<string> {
    const client = await this.init();
    return new Promise<string>((resolve, reject) => {
      this.pending = { resolve, reject };
      client.requestAccessToken({ prompt: this.token ? '' : 'consent' });
    });
  }

  /** Token provider for GoogleApi: reuses the token, silently refreshes when possible. */
  getToken = async (): Promise<string> => {
    if (this.token && this.token.expiresAt > Date.now()) return this.token.value;
    return this.signIn();
  };

  signOut(): void {
    if (this.token) window.google?.accounts.oauth2.revoke(this.token.value);
    this.token = null;
  }
}
