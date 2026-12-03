import type { ClaudeClient } from '../llm/client';
import { GoogleApi, parseGoogleLink, publicExportUrl } from '../google';
import type { ParsedSource, SourceInput } from '../types';
import { CancelledError, FatalError, SourceLoadError, errorMessage } from '../util/errors';
import { parseBytes, parseText, type PageRenderer } from './parsers';

export interface LoadContext {
  client?: ClaudeClient;
  google?: GoogleApi;
  signal?: AbortSignal;
  pdfPageRenderer?: PageRenderer;
  log?: (msg: string) => void;
}

const DIRECT_FETCH_TIMEOUT = 20_000;

export async function loadSource(input: SourceInput, ctx: LoadContext): Promise<ParsedSource> {
  if (input.origin.type === 'file') {
    const bytes = new Uint8Array(await input.origin.file.arrayBuffer());
    return parseBytes(bytes, { name: input.name, mime: input.origin.file.type, pdfPageRenderer: ctx.pdfPageRenderer });
  }
  return loadUrl(input.origin.url.trim(), ctx);
}

/**
 * URL loading strategy, from cheapest to most universal:
 *  1. Google Drive/Docs/Sheets via API when the user is signed in to Google;
 *  2. direct browser fetch (works for CORS-enabled hosts and in Node);
 *  3. Claude web fetch server tool (bypasses CORS; HTML and PDF only).
 */
async function loadUrl(url: string, ctx: LoadContext): Promise<ParsedSource> {
  try {
    new URL(url);
  } catch {
    throw new SourceLoadError(`Некорректная ссылка: ${url}`, 'bad_url');
  }
  const errors: string[] = [];
  const google = parseGoogleLink(url);

  if (google && ctx.google) {
    try {
      const file = await ctx.google.downloadFile(google, ctx.signal);
      return await parseBytes(file.bytes, { name: file.name, mime: file.mime, pdfPageRenderer: ctx.pdfPageRenderer });
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      errors.push(`Google API: ${errorMessage(e)}`);
    }
  }

  const fetchUrl = google ? publicExportUrl(google) : url;

  try {
    const res = await fetchWithTimeout(fetchUrl, DIRECT_FETCH_TIMEOUT, ctx.signal);
    if (res.ok) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      const name = new URL(res.url || fetchUrl).pathname.split('/').pop() ?? '';
      return await parseBytes(bytes, {
        name,
        mime: res.headers.get('content-type') ?? '',
        pdfPageRenderer: ctx.pdfPageRenderer,
      });
    }
    errors.push(`прямая загрузка: HTTP ${res.status}`);
  } catch (e) {
    if (e instanceof CancelledError || ctx.signal?.aborted) throw new CancelledError();
    if (e instanceof SourceLoadError && e.code !== 'empty') throw e;
    errors.push('прямая загрузка недоступна (CORS/сеть)');
  }

  if (ctx.client) {
    try {
      ctx.log?.(`Загрузка ${fetchUrl} через Claude web fetch…`);
      const doc = await ctx.client.fetchUrl(fetchUrl, ctx.signal);
      if (doc.kind === 'pdf') {
        const bin = atob(doc.data);
        const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        return await parseBytes(bytes, { name: 'document.pdf', pdfPageRenderer: ctx.pdfPageRenderer });
      }
      return parseText(doc.data, doc.title);
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      if (e instanceof FatalError && e.code !== 'web_fetch_disabled') throw e;
      errors.push(`Claude web fetch: ${errorMessage(e)}`);
    }
  } else {
    errors.push('Claude web fetch: не задан API-ключ');
  }

  throw new SourceLoadError(
    `Не удалось загрузить ${url} (${errors.join('; ')}). Скачайте документ и загрузите его файлом.`,
    'url_failed',
  );
}

async function fetchWithTimeout(url: string, ms: number, signal?: AbortSignal): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
