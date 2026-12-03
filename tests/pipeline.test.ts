import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { planMatches, resolveWithLlm } from '../src/core/matching/match';
import { parseCodes } from '../src/core/matching/codes';
import { computeStats, prepareSources, runFill } from '../src/core/pipeline';
import { buildTargetRows, detectTargetPlan, readTargetXlsx, writeXlsx } from '../src/core/target/target';
import type { SourceRecord, TargetPlan } from '../src/core/types';
import { CancelledError } from '../src/core/util/errors';
import { mockClient, userText } from './helpers';

async function targetWorkbook(): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Лист1');
  ws.addRow([
    'Код услуги по номенклатуре',
    'Код по прейскуранту',
    'Наименование услуги',
    'Цена, руб.',
    'Мариинская',
    'Елизаветинская',
  ]);
  ws.addRow([
    'В01.001.001',
    '01.10.01',
    'Прием (осмотр,консультация) врача-акушера-гинеколога первичный (для юр лиц)',
    2500,
  ]);
  ws.addRow(['В01.023.001', '01.10.25', 'Прием (осмотр,консультация) врача-невролога первичный (для юр лиц)', 2500]);
  ws.addRow([
    'В01.023.001',
    '01.10.27',
    'Прием (осмотр,консультация) врача-невролога первичный (зав.отделения или кмн) (для юр лиц)',
    3500,
  ]);
  ws.addRow(['A16.20.001', '39.01.01', 'Удаление кисты яичника', 30000]);
  ws.addRow(['A03.20.001', '02.01.01', 'Кольпоскопия', 1800, 1234]); // already filled
  ws.addRow([null, '54.01.31', 'Пребывание в палате "ЛЮКС"', 4600]);
  ws.getCell('E1').note = 'existing';
  return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

const mariinskyCsv = [
  'Код услуги;Код по прейскуранту;Наименование услуги;Цена, руб.',
  '01.001.001.005;74-01;Консультативный прием врача-акушера-гинеколога стационарного больного;1 800,00',
  '01.001.001;75-01;Прием (осмотр, консультация) врача-акушера-гинеколога первичный;2 200,00',
  '01.023.001;75-10;Прием врача-невролога первичный;2 100,00',
  '01.023.001.001;75-11;Прием врача-невролога первичный (заведующий отделением, к.м.н.);3 300,00',
  '16.20.001;80-01;Удаление кисты яичника;25 000,00',
  '03.20.001;81-01;Кольпоскопия;1 500,00',
].join('\n');

const elizaPage = `Платные услуги
Консультации
B01.001.001 | Прием врача-акушера-гинеколога, первичный | 2 000,00
B01.023.001 | Прием врача-невролога, первичный | 2 000,00
Стационарная помощь
A16.20.001 | Удаление кисты яичника | 10 000,00`;

describe('end-to-end pipeline (mocked Claude)', () => {
  it('fills the table from a file and a URL, keeping existing values', async () => {
    const bytes = await targetWorkbook();
    const target = await readTargetXlsx(bytes, 'target.xlsx');
    const plan = detectTargetPlan(target.sheets[0].grid, 'Лист1')!;
    expect(plan).toMatchObject({ headerRow: 1, codeColumn: 0, nameColumn: 2 });
    expect(plan.fillColumns.map((c) => c.header)).toEqual(['Мариинская', 'Елизаветинская']);

    const { client, requests } = mockClient((req) => {
      const tool = req.tools?.[0];
      if (tool?.type?.startsWith('web_fetch'))
        return {
          stopReason: 'end_turn',
          blocks: [
            {
              type: 'web_fetch_tool_result',
              tool_use_id: 's',
              content: {
                type: 'web_fetch_result',
                url: 'u',
                content: { type: 'document', source: { type: 'text', media_type: 'text/plain', data: elizaPage } },
              },
            },
          ],
        };
      const text = userText(req);
      if (tool?.name === 'record_rows')
        return {
          tool: 'record_rows',
          input: {
            rows: [
              {
                code: 'B01.001.001',
                name: 'Прием врача-акушера-гинеколога, первичный',
                price: 2000,
                section: 'Консультации',
              },
              { code: 'B01.023.001', name: 'Прием врача-невролога, первичный', price: 2000, section: 'Консультации' },
              { code: 'A16.20.001', name: 'Удаление кисты яичника', price: 10000 },
            ],
          },
        };
      // matching: choose by simple rules to emulate the model
      const matches = [...text.matchAll(/### (T\d+): [^|]*\| (.+)\n[^\n]*\n((?:\[.+\n)+)/g)].map((m) => {
        const [, tid, name, cands] = m;
        const lines = cands.trim().split('\n');
        const wantsHead = /зав|кмн/.test(name);
        const pick = lines.find((l) => (wantsHead ? /заведующ/.test(l) : !/заведующ|стационарн/.test(l)));
        return {
          target_id: tid,
          candidate_id: pick ? pick.match(/\[(.+?)\]/)![1] : null,
          confidence: 'high',
          reason: 'тест',
        };
      });
      return { tool: 'submit_matches', input: { matches } };
    });

    const prepared = await prepareSources(
      [
        { id: 'mar', name: 'Мариинская.csv', origin: { type: 'file', file: new Blob([mariinskyCsv]) } },
        {
          id: 'eli',
          name: 'https://elizahospital.example/paid-services/',
          origin: { type: 'url', url: 'https://elizahospital.example/paid-services/' },
        },
      ],
      { client },
    );
    expect(prepared.every((p) => p.parsed)).toBe(true);

    const finalPlan: TargetPlan = { ...plan, mapping: { 4: ['mar'], 5: ['eli'] } };
    const rows = buildTargetRows(target.sheets[0].grid, finalPlan);
    const result = await runFill({
      rows,
      plan: finalPlan,
      sources: prepared,
      client,
      options: { taskDescription: 'сравнить цены', nameFallback: true, overwrite: false },
    });

    const price = (row: number, col: number) =>
      result.results.find((r) => r.rowNumber === row && r.columnIndex === col)?.record?.price;
    expect(price(2, 4)).toBe(2200); // not the inpatient consultation variant
    expect(price(3, 4)).toBe(2100);
    expect(price(4, 4)).toBe(3300); // head-of-department variant
    expect(price(5, 4)).toBe(25000);
    expect(result.results.some((r) => r.rowNumber === 6 && r.columnIndex === 4)).toBe(false); // pre-filled cell skipped
    expect(price(2, 5)).toBe(2000);
    expect(price(5, 5)).toBe(10000);
    expect(price(4, 5)).toBeUndefined();

    // the user's task reaches the matching prompt
    expect(requests.some((r) => userText(r).includes('Задача пользователя: сравнить цены'))).toBe(true);

    const stats = computeStats(result.results, finalPlan);
    expect(stats[0].high).toBeGreaterThanOrEqual(4);

    const out = await writeXlsx(bytes, finalPlan, rows, result.results, {
      minConfidence: 'medium',
      overwrite: false,
      addNotes: true,
      highlight: true,
      sourceNames: { mar: 'Мариинская.csv', eli: 'elizahospital' },
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(out.bytes.buffer as ArrayBuffer);
    const ws = wb.getWorksheet('Лист1')!;
    expect(ws.getCell('E2').value).toBe(2200);
    expect(String(ws.getCell('E2').note)).toContain('Мариинская.csv');
    expect(ws.getCell('E6').value).toBe(1234); // untouched
    expect(ws.getCell('D2').value).toBe(2500); // original data untouched
    expect(wb.getWorksheet('Отчёт ИИ')!.rowCount).toBeGreaterThan(5);
    expect(out.written).toBeGreaterThanOrEqual(6);
  });

  it('auto-accepts unambiguous exact codes without calling the LLM', () => {
    const rec = (id: string, code: string, name: string, price: number): SourceRecord => ({
      id,
      sourceId: 's',
      rawCode: code,
      codes: parseCodes(code),
      name,
      price,
    });
    const rows = [
      {
        rowNumber: 2,
        rawCode: 'A03.20.001',
        codes: parseCodes('A03.20.001'),
        name: 'Кольпоскопия',
        existing: { 4: null },
      },
      {
        rowNumber: 3,
        rawCode: 'В01.023.001',
        codes: parseCodes('В01.023.001'),
        name: 'Прием невролога первичный',
        existing: { 4: null },
      },
      {
        rowNumber: 4,
        rawCode: 'В01.023.001',
        codes: parseCodes('В01.023.001'),
        name: 'Прием невролога первичный (зав.)',
        existing: { 4: null },
      },
    ];
    const plan: TargetPlan = {
      sheetName: 'x',
      headerRow: 1,
      codeColumn: 0,
      nameColumn: 2,
      fillColumns: [{ index: 4, header: 'H' }],
      mapping: { 4: ['s'] },
    };
    const { decided, pending } = planMatches(
      rows,
      plan,
      {
        s: [
          rec('1', 'A03.20.001', 'Кольпоскопия', 2000),
          rec('2', 'B01.023.001', 'Прием врача-невролога первичный', 2100),
        ],
      },
      { nameFallback: true, overwrite: false },
    );
    expect(decided).toHaveLength(1);
    expect(decided[0]).toMatchObject({ rowNumber: 2, method: 'auto-code', confidence: 'high' });
    expect(pending.map((p) => p.row.rowNumber)).toEqual([3, 4]); // duplicated target code → needs judgement
  });

  it('marks rows that need the LLM when no API key is configured', async () => {
    const row = { rowNumber: 3, rawCode: 'B01.023.001', codes: parseCodes('B01.023.001'), name: 'Прием', existing: {} };
    const [r] = await resolveWithLlm(
      [{ row, columnIndex: 4, candidates: [], via: 'code' }],
      {},
      {
        nameFallback: true,
        overwrite: false,
      },
    );
    expect(r).toMatchObject({ method: 'needs-ai', record: null });
  });

  it('can be cancelled', async () => {
    const ctrl = new AbortController();
    const { client } = mockClient(async () => {
      ctrl.abort();
      return { tool: 'record_rows', input: { rows: [] } };
    });
    const prepared = await prepareSources(
      [
        {
          id: 'p',
          name: 'p.txt',
          origin: { type: 'file', file: new Blob(['В01.003.001 | Осмотр | 3000,00\n'.repeat(5)]) },
        },
      ],
      { client },
    );
    const plan: TargetPlan = {
      sheetName: 'x',
      headerRow: 1,
      codeColumn: 0,
      nameColumn: 1,
      fillColumns: [{ index: 2, header: 'H' }],
      mapping: { 2: ['p'] },
    };
    await expect(
      runFill({
        rows: [],
        plan,
        sources: prepared,
        client,
        options: { taskDescription: '', nameFallback: true, overwrite: false },
        signal: ctrl.signal,
      }),
    ).rejects.toBeInstanceOf(CancelledError);
  });
});
