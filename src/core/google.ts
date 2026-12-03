import { withRetry } from './util/async';
import { AppError, FatalError } from './util/errors';
import type { CellValue } from './types';

/**
 * Google Sheets / Drive REST helpers. Authentication is handled by the caller
 * (Google Identity Services in the browser) which supplies an access token.
 */

export type TokenProvider = () => Promise<string>;

export type GoogleLink =
  { type: 'sheet'; id: string; gid?: string } | { type: 'doc'; id: string } | { type: 'file'; id: string };

export function parseGoogleLink(url: string): GoogleLink | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/(^|\.)google\.com$/.test(u.hostname)) return null;
  const id = u.pathname.match(/\/d\/([a-zA-Z0-9_-]{20,})/)?.[1] ?? u.searchParams.get('id');
  if (!id) return null;
  if (u.pathname.includes('/spreadsheets/')) {
    const gid = u.hash.match(/gid=(\d+)/)?.[1] ?? u.searchParams.get('gid') ?? undefined;
    return { type: 'sheet', id, gid };
  }
  if (u.pathname.includes('/document/')) return { type: 'doc', id };
  return { type: 'file', id };
}

/** Public export URL usable without OAuth (for documents shared "anyone with the link"). */
export function publicExportUrl(link: GoogleLink): string {
  switch (link.type) {
    case 'sheet':
      return `https://docs.google.com/spreadsheets/d/${link.id}/export?format=csv${link.gid ? `&gid=${link.gid}` : ''}`;
    case 'doc':
      return `https://docs.google.com/document/d/${link.id}/export?format=html`;
    default:
      return `https://drive.google.com/uc?export=download&id=${link.id}`;
  }
}

class GoogleApiError extends AppError {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message, `google_${status}`);
  }
}

export class GoogleApi {
  constructor(private getToken: TokenProvider) {}

  private async fetch(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    return withRetry(
      async () => {
        const token = await this.getToken();
        const res = await fetch(url, {
          ...init,
          signal,
          headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
        });
        if (res.ok) return res;
        const body = await res.text().catch(() => '');
        const msg = (() => {
          try {
            return JSON.parse(body).error?.message ?? body;
          } catch {
            return body;
          }
        })();
        if (res.status === 401) throw new FatalError('Сессия Google истекла — войдите снова', 'google_auth');
        if (res.status === 403) throw new GoogleApiError(403, `Нет доступа к документу Google (403): ${msg}`);
        if (res.status === 404)
          throw new GoogleApiError(404, 'Документ Google не найден (404) — проверьте ссылку и доступ');
        throw new GoogleApiError(res.status, `Google API ${res.status}: ${msg}`);
      },
      {
        retries: 5,
        signal,
        shouldRetry: (e) =>
          e instanceof TypeError || (e instanceof GoogleApiError && (e.status === 429 || e.status >= 500)),
      },
    );
  }

  async downloadFile(
    link: GoogleLink,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; name: string; mime: string }> {
    const meta = (await (
      await this.fetch(
        `https://www.googleapis.com/drive/v3/files/${link.id}?fields=name,mimeType&supportsAllDrives=true`,
        {},
        signal,
      )
    ).json()) as { name: string; mimeType: string };
    let url: string;
    let mime = meta.mimeType;
    let name = meta.name;
    if (meta.mimeType === 'application/vnd.google-apps.spreadsheet') {
      mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      url = `https://www.googleapis.com/drive/v3/files/${link.id}/export?mimeType=${encodeURIComponent(mime)}`;
      name += '.xlsx';
    } else if (meta.mimeType === 'application/vnd.google-apps.document') {
      mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      url = `https://www.googleapis.com/drive/v3/files/${link.id}/export?mimeType=${encodeURIComponent(mime)}`;
      name += '.docx';
    } else {
      url = `https://www.googleapis.com/drive/v3/files/${link.id}?alt=media&supportsAllDrives=true`;
    }
    const res = await this.fetch(url, {}, signal);
    return { bytes: new Uint8Array(await res.arrayBuffer()), name, mime };
  }

  async getSpreadsheet(id: string, signal?: AbortSignal) {
    const res = await this.fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=properties.title,sheets.properties`,
      {},
      signal,
    );
    return (await res.json()) as {
      properties: { title: string };
      sheets: Array<{
        properties: { sheetId: number; title: string; gridProperties: { rowCount: number; columnCount: number } };
      }>;
    };
  }

  async readValues(id: string, sheetTitle: string, signal?: AbortSignal): Promise<CellValue[][]> {
    const range = encodeURIComponent(quoteSheet(sheetTitle));
    const res = await this.fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${range}?valueRenderOption=UNFORMATTED_VALUE&majorDimension=ROWS`,
      {},
      signal,
    );
    const data = (await res.json()) as { values?: unknown[][] };
    return (data.values ?? []).map((r) =>
      r.map((v) => (v === '' || v === undefined ? null : typeof v === 'number' ? v : String(v))),
    );
  }

  /** Writes single cells in batches (never touches cells that are not in `cells`). */
  async writeCells(
    id: string,
    sheetTitle: string,
    cells: Array<{ row: number; col: number; value: CellValue }>,
    signal?: AbortSignal,
  ): Promise<void> {
    for (let i = 0; i < cells.length; i += 500) {
      const data = cells.slice(i, i + 500).map((c) => ({
        range: `${quoteSheet(sheetTitle)}!${columnLetter(c.col)}${c.row}`,
        values: [[c.value]],
      }));
      await this.fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchUpdate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ valueInputOption: 'RAW', data }),
        },
        signal,
      );
    }
  }

  /** Adds notes and background colours to cells (spreadsheets.batchUpdate). */
  async annotateCells(
    id: string,
    sheetId: number,
    cells: Array<{ row: number; col: number; note: string; color?: { red: number; green: number; blue: number } }>,
    signal?: AbortSignal,
  ): Promise<void> {
    for (let i = 0; i < cells.length; i += 400) {
      const requests = cells.slice(i, i + 400).map((c) => ({
        updateCells: {
          range: {
            sheetId,
            startRowIndex: c.row - 1,
            endRowIndex: c.row,
            startColumnIndex: c.col,
            endColumnIndex: c.col + 1,
          },
          rows: [
            { values: [{ note: c.note, ...(c.color ? { userEnteredFormat: { backgroundColor: c.color } } : {}) }] },
          ],
          fields: c.color ? 'note,userEnteredFormat.backgroundColor' : 'note',
        },
      }));
      await this.fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${id}:batchUpdate`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requests }) },
        signal,
      );
    }
  }

  async addSheetWithValues(id: string, title: string, values: CellValue[][], signal?: AbortSignal): Promise<void> {
    await this.fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${id}:batchUpdate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requests: [
            { addSheet: { properties: { title, gridProperties: { rowCount: values.length + 10, columnCount: 12 } } } },
          ],
        }),
      },
      signal,
    );
    await this.fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(`${quoteSheet(title)}!A1`)}?valueInputOption=RAW`,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values }) },
      signal,
    );
  }
}

export function quoteSheet(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

export function columnLetter(index: number): string {
  let s = '';
  let n = index + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
