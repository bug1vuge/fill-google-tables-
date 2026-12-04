import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { CORRECTION_HEADER, KnowledgeBase, VERDICT_HEADER, learnFromReviewedWorkbook } from '../src/core/knowledge';
import { parseCodes } from '../src/core/matching/codes';
import { planMatches, resolveWithLlm } from '../src/core/matching/match';
import { REPORT_HEADER } from '../src/core/target/target';
import type { SourceRecord, TargetPlan, TargetRow } from '../src/core/types';
import { mockClient, userText } from './helpers';

const rec = (id: string, code: string, name: string, price: number): SourceRecord => ({
  id,
  sourceId: 's',
  rawCode: code,
  codes: parseCodes(code),
  name,
  price,
});
const row = (n: number, code: string, name: string): TargetRow => ({
  rowNumber: n,
  rawCode: code,
  codes: parseCodes(code),
  name,
  existing: {},
});
const plan: TargetPlan = {
  sheetName: 'x',
  headerRow: 1,
  codeColumn: 0,
  nameColumn: 1,
  fillColumns: [{ index: 7, header: 'Мариинская' }],
  mapping: { 7: ['s'] },
};

async function reviewedWorkbook(lines: Array<Record<string, string | number>>): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('К проверке');
  ws.addRow(REPORT_HEADER);
  for (const l of lines) ws.addRow(REPORT_HEADER.map((h) => l[h] ?? null));
  return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

describe('learning from a reviewed report', () => {
  it('turns yes/no marks and corrections into knowledge with accuracy stats', async () => {
    const bytes = await reviewedWorkbook([
      {
        Строка: 2,
        'Код (наш)': 'В01.023.001',
        'Наименование (наше)': 'Прием врача-невролога первичный',
        Столбец: 'Мариинская',
        Уверенность: 'средняя',
        'Код в источнике': '01.023.001.001',
        'Наименование в источнике': 'Амбулаторный прием врача-невролога, первичный',
        [VERDICT_HEADER]: 'да',
      },
      {
        Строка: 3,
        'Код (наш)': 'В01.023.001',
        'Наименование (наше)': 'Прием врача-невролога первичный (зав. отделением)',
        Столбец: 'Мариинская',
        Уверенность: 'средняя',
        'Код в источнике': '01.023.001.001',
        'Наименование в источнике': 'Амбулаторный прием врача-невролога, первичный',
        [VERDICT_HEADER]: 'нет',
        [CORRECTION_HEADER]: '01.023.001.009',
      },
      {
        Строка: 4,
        'Код (наш)': 'A24.01.005',
        'Наименование (наше)': 'Криомассаж кожи',
        Столбец: 'Мариинская',
        Уверенность: 'низкая',
        'Код в источнике': '24.01.005.001',
        'Наименование в источнике': 'Криосауна',
        [VERDICT_HEADER]: 'нет',
        [CORRECTION_HEADER]: 'нет услуги',
      },
      { Строка: 5, 'Наименование (наше)': 'не отмечено', Столбец: 'Мариинская' },
    ]);
    const res = await learnFromReviewedWorkbook(bytes);
    expect(res).toMatchObject({ reviewed: 3, correct: 1, wrong: 2 });
    expect(res.byConfidence['средняя']).toEqual({ correct: 1, wrong: 1 });
    expect(res.entries.map((e) => e.decision.kind)).toEqual(['match', 'reject', 'match', 'reject', 'none']);

    const kb = new KnowledgeBase(res.entries);
    const pool = [
      rec('a', '01.023.001.001', 'Амбулаторный прием врача-невролога, первичный', 2100),
      rec('b', '01.023.001.009', 'Амбулаторный прием заведующего отделением, первичный', 3300),
      rec('c', '24.01.005.001', 'Криосауна', 1000),
    ];
    const { decided, pending } = planMatches(
      [
        row(2, 'В01.023.001', 'Прием врача-невролога первичный'),
        row(3, 'В01.023.001', 'Прием врача-невролога первичный (зав. отделением)'),
        row(4, 'A24.01.005', 'Криомассаж кожи'),
      ],
      plan,
      { s: pool },
      { nameFallback: true, overwrite: false, knowledge: kb },
    );
    expect(pending).toHaveLength(0);
    expect(decided.map((d) => [d.rowNumber, d.method, d.record?.price ?? null])).toEqual([
      [2, 'memory', 2100],
      [3, 'memory', 3300],
      [4, 'memory', null],
    ]);
  });

  it('survives export/import and removes rejected candidates', () => {
    const kb = new KnowledgeBase([
      {
        hospital: 'Мариинская',
        targetCode: 'A16.20.001',
        targetName: 'Удаление кисты яичника',
        decision: { kind: 'reject', sourceCode: null, sourceName: 'Удаление кисты яичника лапароскопическое' },
        updatedAt: '',
      },
    ]);
    const copy = KnowledgeBase.fromFile(JSON.parse(JSON.stringify(kb.toFile())));
    expect(copy.size).toBe(1);
    const { pending } = planMatches(
      [row(2, 'A16.20.001', 'Удаление кисты яичника')],
      plan,
      {
        s: [
          rec('a', 'A16.20.001.001', 'Удаление кисты яичника лапароскопическое', 30000),
          rec('b', 'A16.20.001.002', 'Удаление кисты яичника лапаротомическое', 25000),
        ],
      },
      { nameFallback: false, overwrite: false, knowledge: copy },
    );
    expect(pending[0].candidates.map((c) => c.id)).toEqual(['b']);
    expect(() => KnowledgeBase.fromFile({ foo: 1 })).toThrow();
  });

  it('shows confirmed decisions to the model as examples', async () => {
    const kb = new KnowledgeBase([
      {
        hospital: 'Мариинская',
        targetCode: 'B01.015.001',
        targetName: 'Прием врача-кардиолога первичный',
        decision: {
          kind: 'match',
          sourceCode: '01.015.001.001',
          sourceName: 'Амбулаторный прием врача-кардиолога, первичный',
        },
        updatedAt: '',
      },
    ]);
    const { client, requests } = mockClient(() => ({ tool: 'submit_matches', input: { matches: [] } }));
    await resolveWithLlm(
      [{ row: row(5, 'B01.015.002', 'Прием врача-кардиолога повторный'), columnIndex: 7, candidates: [], via: 'code' }],
      { 7: 'Мариинская' },
      { client, nameFallback: false, overwrite: false, knowledge: kb },
    );
    expect(userText(requests[0])).toContain('Проверенные решения сотрудника');
    expect(userText(requests[0])).toContain('Амбулаторный прием врача-кардиолога, первичный');
  });
});
