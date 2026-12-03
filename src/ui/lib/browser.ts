import { clear, createStore, get, set } from 'idb-keyval';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { configurePdfWorker, type PageRenderer } from '../../core/sources/parsers';
import type { KeyValueStore } from '../../core/util/cache';

configurePdfWorker(pdfWorkerUrl);

/** IndexedDB-backed checkpoint store (survives reloads and crashes). */
export class IdbStore implements KeyValueStore {
  private store = createStore('fill-google-tables', 'llm-cache');
  get<T>(key: string) {
    return get<T>(key, this.store);
  }
  set<T>(key: string, value: T) {
    return set(key, value, this.store);
  }
  clear() {
    return clear(this.store);
  }
}

interface PdfPage {
  getViewport(o: { scale: number }): { width: number; height: number };
  render(o: { canvasContext: CanvasRenderingContext2D; viewport: unknown; canvas: HTMLCanvasElement }): {
    promise: Promise<void>;
  };
}

/** Renders scanned PDF pages to PNG so that Claude can read them. */
export const renderPdfPage: PageRenderer = async (page, label) => {
  const p = page as PdfPage;
  const base = p.getViewport({ scale: 1 });
  const scale = Math.min(2.5, 1600 / Math.max(base.width, base.height));
  const viewport = p.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  await p.render({ canvasContext: ctx, viewport, canvas }).promise;
  const dataUrl = canvas.toDataURL('image/png');
  return { label, mediaType: 'image/png', base64: dataUrl.slice(dataUrl.indexOf(',') + 1) };
};

export function downloadBlob(data: BlobPart, fileName: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function toCsv(rows: unknown[][]): string {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // ";" + BOM: opens correctly in Russian-locale Excel
  return '\uFEFF' + rows.map((r) => r.map(esc).join(';')).join('\r\n');
}
