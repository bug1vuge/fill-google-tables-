import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { extractRecords, verifyAgainstText } from '../src/core/sources/extract';
import { detectLayout, recordsFromGrid } from '../src/core/sources/grid';
import { detectKind, itemsToLines, parseBytes, parseText, splitText } from '../src/core/sources/parsers';
import type { Grid, ParsedSource } from '../src/core/types';
import { mockClient, userText } from './helpers';

const priceGrid: Grid = {
  label: 'Лист1',
  rows: [
    ['Прейскурант', null, null, null],
    ['№', 'Код услуги', 'Наименование услуги', 'Цена, руб.'],
    ['1. Консультации', null, null, null],
    ['1.1', 'B01.023.001 ', 'Прием (осмотр, консультация) врача-невролога первичный', 2400],
    ['1.2', 'В01.023.002', 'Прием (осмотр, консультация) врача-невролога повторный', '1 900,00'],
    ['2. Операции', null, null, null],
    ['2.1', 'A16.23.063', 'Реконструкция лобно-глазничного комплекса', '20000-'],
    ['2.2', 'A16.20.001', 'Удаление кисты яичника', '15 000,00'],
  ],
};

describe('table extraction', () => {
  it('detects columns by content', () => {
    expect(detectLayout(priceGrid)).toMatchObject({ headerRow: 1, codeCol: 1, nameCol: 2, priceCols: [{ index: 3 }] });
  });

  it('extracts records with sections and hands bad prices to the LLM', () => {
    const res = recordsFromGrid(priceGrid, 's1')!;
    expect(res.records.map((r) => [r.codes[0]?.full, r.price, r.section])).toEqual([
      ['B01.023.001', 2400, '1. Консультации'],
      ['B01.023.002', 1900, '1. Консультации'],
      ['A16.20.001', 15000, '2. Операции'],
    ]);
    expect(res.leftovers).toHaveLength(1);
    expect(res.leftovers[0]).toContain('20000-');
  });

  it('creates one record per price column when there are several', () => {
    const grid: Grid = {
      label: 't',
      rows: [
        ['Код', 'Наименование', 'Цена для физ. лиц', 'Цена для юр. лиц'],
        ['B01.001.001', 'Прием врача-акушера-гинеколога первичный', 2000, 2500],
        ['B01.001.002', 'Прием врача-акушера-гинеколога повторный', 1500, 1800],
        ['A03.20.001', 'Кольпоскопия', 2000, 2200],
      ],
    };
    const res = recordsFromGrid(grid, 's')!;
    expect(res.records).toHaveLength(6);
    expect(res.records[1]).toMatchObject({ price: 2500, priceLabel: 'Цена для юр. лиц' });
  });

  it('returns null for tables that are not price lists', () => {
    expect(
      recordsFromGrid(
        {
          label: 'x',
          rows: [
            ['a', 'b'],
            ['c', 'd'],
            ['e', 'f'],
          ],
        },
        's',
      ),
    ).toBeNull();
  });
});

describe('format detection and parsing', () => {
  it('detects formats by magic bytes', () => {
    expect(detectKind(new TextEncoder().encode('%PDF-1.7'))).toBe('pdf');
    expect(detectKind(new TextEncoder().encode('<!doctype html><table>'))).toBe('html');
    expect(() => detectKind(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]))).toThrow(/xls/);
  });

  it('parses xlsx produced by Excel', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Прайс');
    priceGrid.rows.forEach((r) => ws.addRow(r));
    const bytes = new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
    const parsed = await parseBytes(bytes, { name: 'p.xlsx' });
    expect(parsed.kind).toBe('xlsx');
    expect(recordsFromGrid(parsed.grids[0], 's')!.records).toHaveLength(3);
  });

  it('parses CSV in windows-1251 and HTML tables', async () => {
    const csv = await parseBytes(
      new TextEncoder().encode(
        'Код;Наименование услуги;Цена\nA03.20.001;Кольпоскопия;2000\nA16.20.001;Удаление кисты яичника;10000\nB01.001.001;Прием врача;1500',
      ),
      { name: 'a.csv' },
    );
    expect(recordsFromGrid(csv.grids[0], 's')!.records).toHaveLength(3);
    const html = parseText(
      '<html><body><h2>Цены</h2><table><tr><th>Код</th><th>Услуга</th><th>Цена</th></tr><tr><td>A03.20.001</td><td>Кольпоскопия</td><td>2 000,00</td></tr></table></body></html>',
    );
    expect(html.kind).toBe('html');
    expect(html.textChunks[0].text).toContain('A03.20.001 | Кольпоскопия | 2 000,00');
  });

  it('rebuilds PDF lines and columns from positioned text', () => {
    const t = (str: string, x: number, y: number) => ({ str, transform: [10, 0, 0, 10, x, y], width: str.length * 5 });
    const text = itemsToLines([
      t('2000,00', 500, 700),
      t('A15.03.003', 40, 700),
      t('Наложение гипсовой повязки', 150, 700.5),
      t('Заголовок', 40, 720),
    ]);
    expect(text).toBe('Заголовок\nA15.03.003 | Наложение гипсовой повязки | 2000,00');
  });

  it('splits long text with overlap', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `строка ${i} ${'x'.repeat(50)}`);
    const chunks = splitText(lines.join('\n'), 'ч', 1000);
    expect(chunks.length).toBeGreaterThan(5);
    expect(chunks[1].text.split('\n')[0]).toBe(chunks[0].text.split('\n').at(-3));
  });
});

describe('anti-hallucination check', () => {
  const text = 'В01.023. 001 | Прием врача-невролога | 2 400,00\nA16.20.001 | Удаление кисты | 15 000,50';
  it('accepts values present in the source', () => {
    expect(verifyAgainstText({ code: 'B01.023.001', price: 2400 }, text)).toBe(true);
    expect(verifyAgainstText({ code: 'A16.20.001', price: 15000.5 }, text)).toBe(true);
    expect(verifyAgainstText({ code: null, price: 2400 }, text)).toBe(true);
  });
  it('rejects invented prices or codes', () => {
    expect(verifyAgainstText({ code: 'B01.023.001', price: 2500 }, text)).toBe(false);
    expect(verifyAgainstText({ code: 'A16.20.099', price: 2400 }, text)).toBe(false);
    expect(verifyAgainstText({ code: 'B01.023.001', price: 400 }, text)).toBe(false);
  });
});

describe('LLM extraction', () => {
  const pdf: ParsedSource = {
    kind: 'pdf',
    grids: [],
    imageChunks: [],
    preview: '',
    textChunks: [
      {
        label: 'стр. 1',
        text: 'В01.003.001 | Осмотр анестезиологом первичный | 3000,00\nВ01.003.002 | Осмотр анестезиологом повторный | 2000,00',
      },
      { label: 'стр. 2', text: 'А15.03.003 | Наложение гипсовой повязки | 2000,00' },
    ],
  };

  it('extracts, validates against source text and drops hallucinations', async () => {
    const { client } = mockClient((req) => {
      const t = userText(req);
      if (t.includes('стр. 1'))
        return {
          tool: 'record_rows',
          input: {
            rows: [
              { code: 'В01.003.001', name: 'Осмотр анестезиологом первичный', price: 3000 },
              { code: 'В01.003.002', name: 'Осмотр анестезиологом повторный', price: 2000 },
              { code: 'B01.999.999', name: 'Выдуманная услуга', price: 9999 },
            ],
          },
        };
      return {
        tool: 'record_rows',
        input: { rows: [{ code: 'А15.03.003', name: 'Наложение гипсовой повязки', price: 2000 }] },
      };
    });
    const report = await extractRecords(pdf, 'g', { client });
    expect(report.records.map((r) => r.codes[0].full)).toEqual(['B01.003.001', 'B01.003.002', 'A15.03.003']);
    expect(report.rejected).toBe(1);
    expect(report.method).toBe('llm');
  });

  it('splits a chunk when the answer is truncated', async () => {
    const { client, calls } = mockClient((req) => {
      const t = userText(req);
      if (!t.includes('(ч.')) return { tool: 'record_rows', input: { rows: [] }, stopReason: 'max_tokens' };
      const rows = [];
      if (t.includes('первичный')) rows.push({ code: 'В01.003.001', name: 'Осмотр первичный', price: 3000 });
      if (t.includes('повторный')) rows.push({ code: 'В01.003.002', name: 'Осмотр повторный', price: 2000 });
      return { tool: 'record_rows', input: { rows } };
    });
    const lines = Array.from({ length: 6 }, (_, i) =>
      i < 3 ? 'В01.003.001 | Осмотр первичный | 3000,00' : 'В01.003.002 | Осмотр повторный | 2000,00',
    );
    const report = await extractRecords(
      {
        kind: 'text',
        grids: [],
        imageChunks: [],
        preview: '',
        textChunks: [{ label: 'фрагмент 1', text: lines.join('\n') }],
      },
      's',
      { client },
    );
    expect(calls()).toBe(3);
    expect(report.records).toHaveLength(2); // overlap duplicates are removed
  });

  it('keeps going when one chunk fails permanently', async () => {
    const { client } = mockClient((req) =>
      userText(req).includes('стр. 2')
        ? { status: 400, error: { type: 'invalid_request_error', message: 'bad chunk' } }
        : { tool: 'record_rows', input: { rows: [{ code: 'В01.003.001', name: 'Осмотр', price: 3000 }] } },
    );
    const report = await extractRecords(pdf, 'g', { client });
    expect(report.records).toHaveLength(1);
    expect(report.chunksFailed).toBe(1);
    expect(report.warnings.join()).toMatch(/Не удалось обработать фрагмент/);
  });
});

describe('robust workbook loading', () => {
  it('reads files whose cell notes were re-saved in a layout ExcelJS cannot parse', async () => {
    const JSZip = (await import('jszip')).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Отчёт');
    ws.addRow(['Код', 'Наименование услуги', 'Цена']);
    ws.addRow(['A03.20.001', 'Кольпоскопия', 2000]);
    ws.getCell('C2').note = 'источник';
    const zip = await JSZip.loadAsync((await wb.xlsx.writeBuffer()) as ArrayBuffer);
    // Mimic other tools: absolute part names and non-standard relationship ids.
    for (const path of Object.keys(zip.files).filter((p) => p.endsWith('.rels'))) {
      const xml = await zip.file(path)!.async('string');
      zip.file(path, xml.replace(/Target="\.\.\/(comments\d*\.xml)"/g, 'Target="/xl/comments/$1"'));
    }
    const commentFile = Object.keys(zip.files).find((p) => /comments\d*\.xml$/.test(p))!;
    zip.file(`xl/comments/${commentFile.split('/').pop()}`, await zip.file(commentFile)!.async('string'));
    zip.remove(commentFile);
    const mangled = await zip.generateAsync({ type: 'uint8array' });

    const parsed = await parseBytes(mangled, { name: 'r.xlsx' });
    expect(parsed.grids[0].rows[1]).toEqual(['A03.20.001', 'Кольпоскопия', 2000]);
  });
});

describe('tables mixing nomenclature and internal codes', () => {
  it('finds the code column by its header', () => {
    const grid: Grid = {
      label: 'Для юр. лиц',
      rows: [
        ['Код услуги', 'Код услуг по Прейскуранту', 'Наименование услуги', 'Цена, руб.'],
        ['1.007', '93-02', 'Стерилизация ИМН (1 инструмент) на стерилизаторе', '150,00'],
        ['1.008', '93-03', 'Стерилизация ИМН упаковочного материала заказчика', '120,00'],
        ['1.009', '93-04', 'Стерилизация ИМН в контейнере', '130,00'],
        ['30.01.001', '87-08', 'Повторное оформление (дубликат) сертификата', '220,00'],
      ],
    };
    const res = recordsFromGrid(grid, 's')!;
    expect(res.layout.codeCol).toBe(0);
    expect(res.records.at(-1)!.codes[0].full).toBe('A30.01.001');
  });

  it('does not expect zero-priced lines and does not mistake codes for prices', async () => {
    const { codesOnPriceLines } = await import('../src/core/sources/extract');
    expect([...codesOnPriceLines('06.09.005.02E | 24-38 | КТ органов грудной полости | 0,00')]).toEqual([]);
    expect([...codesOnPriceLines('A06.09.005 | КТ органов грудной полости | 3 500,00')]).toEqual(['A06.09.005']);
    expect([...codesOnPriceLines('A06.09.005 | КТ органов грудной полости (продолжение')]).toEqual([]);
  });
});
