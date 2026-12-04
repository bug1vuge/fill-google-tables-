import type ExcelJS from 'exceljs';
import { parseCodes } from './matching/codes';
import { normalizeText, similarity } from './matching/text';
import { excelCellValue, loadWorkbook } from './sources/parsers';
import type { SourceRecord, TargetRow } from './types';

/**
 * Knowledge base of decisions confirmed by a person.
 *
 * This is how the service "learns" without fine-tuning the model:
 *  - confirmed matches are reused directly in later runs (no LLM, high confidence,
 *    price taken from the current price list so updates still flow in);
 *  - "no such service" decisions stop the same wrong suggestion from coming back;
 *  - rejected pairs remove a wrong candidate for that row;
 *  - the most similar decisions are shown to the model as examples, so it
 *    generalises the person's judgement to rows nobody has checked yet.
 *
 * Entries are keyed by hospital (fill column header) and our service, so the
 * knowledge stays valid when price lists are updated.
 */

export type KnowledgeDecision =
  | { kind: 'match'; sourceCode: string | null; sourceName: string | null; sourcePrice?: number | null }
  | { kind: 'none' }
  | { kind: 'reject'; sourceCode: string | null; sourceName: string; sourcePrice?: number | null };

/** Same price-list line: identical normalised name, or a close name with the same price. */
function sameLine(rec: SourceRecord, name: string | null | undefined, price?: number | null): boolean {
  if (!name) return false;
  if (nameKey(rec.name) === nameKey(name)) return true;
  if (price === null || price === undefined || rec.price !== price) return false;
  return similarity(rec.name, name) >= 0.6;
}

export interface KnowledgeEntry {
  hospital: string;
  targetCode: string | null;
  targetName: string;
  decision: KnowledgeDecision;
  updatedAt: string;
}

export interface KnowledgeFile {
  format: 'fill-google-tables/knowledge';
  version: 1;
  entries: KnowledgeEntry[];
}

export const hospitalKey = (header: string) => normalizeText(header);
const targetKey = (code: string | null, name: string) => `${parseCodes(code)[0]?.full ?? ''}|${normalizeText(name)}`;
const nameKey = (s: string | null | undefined) => normalizeText(s ?? '');

export class KnowledgeBase {
  private byTarget = new Map<string, KnowledgeEntry[]>();

  constructor(entries: KnowledgeEntry[] = []) {
    this.addAll(entries);
  }

  get size(): number {
    let n = 0;
    for (const l of this.byTarget.values()) n += l.length;
    return n;
  }

  entries(): KnowledgeEntry[] {
    return [...this.byTarget.values()].flat();
  }

  private key(hospital: string, code: string | null, name: string) {
    return `${hospitalKey(hospital)}#${targetKey(code, name)}`;
  }

  /** Adds or replaces entries; a newer positive/none decision replaces older ones. */
  addAll(entries: KnowledgeEntry[]): { added: number; updated: number } {
    let added = 0;
    let updated = 0;
    for (const e of entries) {
      const k = this.key(e.hospital, e.targetCode, e.targetName);
      const list = this.byTarget.get(k) ?? [];
      if (e.decision.kind === 'reject') {
        const dup = list.find(
          (x) =>
            x.decision.kind === 'reject' &&
            nameKey(x.decision.sourceName) === nameKey((e.decision as { sourceName: string }).sourceName),
        );
        if (dup) continue;
        list.push(e);
        added++;
      } else {
        const idx = list.findIndex((x) => x.decision.kind !== 'reject');
        if (idx >= 0) {
          list[idx] = e;
          updated++;
        } else {
          list.push(e);
          added++;
        }
      }
      this.byTarget.set(k, list);
    }
    return { added, updated };
  }

  lookup(hospital: string, row: Pick<TargetRow, 'rawCode' | 'name'>): KnowledgeEntry[] {
    return this.byTarget.get(this.key(hospital, row.rawCode, row.name)) ?? [];
  }

  /** Candidates the person said are wrong for this row. */
  isRejected(hospital: string, row: Pick<TargetRow, 'rawCode' | 'name'>, rec: SourceRecord): boolean {
    return this.lookup(hospital, row).some(
      (e) => e.decision.kind === 'reject' && sameLine(rec, e.decision.sourceName, e.decision.sourcePrice),
    );
  }

  /**
   * Applies a confirmed decision if possible.
   * Returns the record to use, `null` for "no such service", or undefined if unknown.
   */
  resolve(
    hospital: string,
    row: Pick<TargetRow, 'rawCode' | 'name'>,
    pool: SourceRecord[],
  ): SourceRecord | null | undefined {
    const entry = this.lookup(hospital, row).find((e) => e.decision.kind !== 'reject');
    if (!entry) return undefined;
    if (entry.decision.kind === 'none') return null;
    const d = entry.decision as Extract<KnowledgeDecision, { kind: 'match' }>;
    const code = parseCodes(d.sourceCode)[0]?.full;
    const byName = d.sourceName ? pool.filter((r) => nameKey(r.name) === nameKey(d.sourceName)) : [];
    const exact = byName.find((r) => !code || r.codes.some((c) => c.full === code)) ?? byName[0];
    if (exact) return exact;
    // Names written by a person may differ slightly from the price list: use the price as a key.
    const byNameAndPrice = pool
      .filter((r) => sameLine(r, d.sourceName, d.sourcePrice))
      .sort((a, b) => similarity(d.sourceName!, b.name) - similarity(d.sourceName!, a.name));
    if (byNameAndPrice.length) return byNameAndPrice[0];
    if (code) {
      const byCode = pool.filter((r) => r.codes.some((c) => c.full === code));
      if (byCode.length === 1) return byCode[0];
      if (byCode.length > 1) {
        const ref = d.sourceName ?? row.name;
        return byCode.sort((a, b) => similarity(ref, b.name) - similarity(ref, a.name))[0];
      }
    }
    return undefined; // price list changed — let the normal flow decide
  }

  /** Most similar confirmed decisions, formatted as examples for the model. */
  examplesFor(names: string[], limit = 8): string[] {
    const all = this.entries();
    if (all.length === 0) return [];
    const scored = all
      .map((e) => ({ e, score: Math.max(...names.map((n) => similarity(n, e.targetName))) }))
      .filter((x) => x.score >= 0.4)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return scored.map(({ e }) => {
      const ours = `«${e.targetName}»`;
      switch (e.decision.kind) {
        case 'match':
          return `- ${e.hospital}: ${ours} → верно сопоставлено с «${e.decision.sourceName ?? e.decision.sourceCode}»`;
        case 'none':
          return `- ${e.hospital}: ${ours} → у больницы нет такой услуги (null)`;
        default:
          return `- ${e.hospital}: ${ours} → НЕВЕРНО сопоставлять с «${e.decision.sourceName}»`;
      }
    });
  }

  toFile(): KnowledgeFile {
    return { format: 'fill-google-tables/knowledge', version: 1, entries: this.entries() };
  }

  static fromFile(data: unknown): KnowledgeBase {
    const f = data as Partial<KnowledgeFile>;
    if (!f || f.format !== 'fill-google-tables/knowledge' || !Array.isArray(f.entries))
      throw new Error('Это не файл базы знаний сервиса');
    return new KnowledgeBase(f.entries.filter((e) => e && e.hospital && e.targetName && e.decision));
  }
}

/* ------------------------------------------------------------------ */
/* Learning from a reviewed report                                    */
/* ------------------------------------------------------------------ */

export const VERDICT_HEADER = 'Верно? (да/нет)';
export const CORRECTION_HEADER = 'Правильный код или «нет услуги»';

export interface LearnSummary {
  entries: KnowledgeEntry[];
  reviewed: number;
  correct: number;
  wrong: number;
  /** Accuracy of the reviewed cells by confidence label. */
  byConfidence: Record<string, { correct: number; wrong: number }>;
  skipped: number;
}

const YES = /^(да|д|yes|y|верно|ок|ok|\+|1|✓|✔)$/i;
const NO = /^(нет|н|no|n|неверно|ошибка|-|0|✗|✘|x)$/i;
const NO_SERVICE = /нет\s*(такой\s*)?услуг|отсутств|^нет$|^-$/i;

/**
 * Reads a filled-in report ("Отчёт ИИ" or "К проверке") where a person marked
 * each line in the "Верно?" column, and turns the marks into knowledge entries.
 */
export async function learnFromReviewedWorkbook(bytes: Uint8Array): Promise<LearnSummary> {
  const wb = await loadWorkbook(bytes);
  const out: LearnSummary = { entries: [], reviewed: 0, correct: 0, wrong: 0, byConfidence: {}, skipped: 0 };
  const now = new Date().toISOString();
  const seen = new Set<string>();

  for (const ws of wb.worksheets) {
    const header = readRow(ws, 1);
    const col = (name: string) => header.findIndex((h) => h.toLowerCase().startsWith(name.toLowerCase()));
    const iVerdict = col('Верно?');
    const iHosp = col('Столбец');
    const iName = col('Наименование (наше)');
    if (iVerdict < 0 || iHosp < 0 || iName < 0) continue;
    const iCode = col('Код (наш)');
    const iSrcCode = col('Код в источнике');
    const iSrcName = col('Наименование в источнике');
    const iConf = col('Уверенность');
    const iFix = col('Правильный');

    for (let r = 2; r <= ws.rowCount; r++) {
      const v = readRow(ws, r);
      const verdict = (v[iVerdict] ?? '').trim();
      const fix = iFix >= 0 ? (v[iFix] ?? '').trim() : '';
      if (!verdict && !fix) continue;
      const hospital = (v[iHosp] ?? '').trim();
      const targetName = (v[iName] ?? '').trim();
      if (!hospital || !targetName) {
        out.skipped++;
        continue;
      }
      const targetCode = iCode >= 0 ? v[iCode] || null : null;
      const srcCode = iSrcCode >= 0 ? v[iSrcCode] || null : null;
      const srcName = iSrcName >= 0 ? v[iSrcName] || null : null;
      const dedupe = `${hospital}|${targetCode}|${targetName}|${srcName}`;
      if (seen.has(dedupe)) continue; // same line on both report sheets
      seen.add(dedupe);

      const conf = iConf >= 0 ? v[iConf] || '—' : '—';
      const isYes = YES.test(verdict);
      const isNo = NO.test(verdict) || (!verdict && !!fix);
      if (!isYes && !isNo) {
        out.skipped++;
        continue;
      }
      out.reviewed++;
      out.byConfidence[conf] ??= { correct: 0, wrong: 0 };
      const base = { hospital, targetCode, targetName, updatedAt: now };

      if (isYes) {
        out.correct++;
        out.byConfidence[conf].correct++;
        if (srcName || srcCode)
          out.entries.push({ ...base, decision: { kind: 'match', sourceCode: srcCode, sourceName: srcName } });
        else out.entries.push({ ...base, decision: { kind: 'none' } });
        continue;
      }
      out.wrong++;
      out.byConfidence[conf].wrong++;
      if (srcName)
        out.entries.push({ ...base, decision: { kind: 'reject', sourceCode: srcCode, sourceName: srcName } });
      if (fix && NO_SERVICE.test(fix)) out.entries.push({ ...base, decision: { kind: 'none' } });
      else if (fix && parseCodes(fix).length)
        out.entries.push({ ...base, decision: { kind: 'match', sourceCode: fix, sourceName: null } });
    }
  }
  return out;
}

function readRow(ws: ExcelJS.Worksheet, r: number): string[] {
  const row = ws.getRow(r);
  const out: string[] = [];
  for (let c = 1; c <= Math.min(ws.columnCount, 40); c++) {
    const v = excelCellValue(row.getCell(c).value);
    out.push(v === null ? '' : String(v));
  }
  return out;
}
