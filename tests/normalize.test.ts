import { describe, expect, it } from 'vitest';
import { codeLikeness, parseCodes } from '../src/core/matching/codes';
import { parsePrice } from '../src/core/matching/price';
import { NameIndex, sharesStem, similarity } from '../src/core/matching/text';
import { columnLetter, parseGoogleLink, publicExportUrl } from '../src/core/google';

const full = (s: string) => parseCodes(s).map((c) => c.full);

describe('parseCodes', () => {
  it('normalises Cyrillic look-alike letters', () => {
    expect(parseCodes('В01.001.001')).toEqual([{ full: 'B01.001.001', base: 'B01.001.001' }]);
    expect(full('А16.20.001')).toEqual(['A16.20.001']);
  });

  it('tolerates spaces and dots after the letter', () => {
    expect(full('А 11.18.001')).toEqual(['A11.18.001']);
    expect(full('А.16.20.001.002')).toEqual(['A16.20.001.002']);
    expect(full('B01.023.001 ')).toEqual(['B01.023.001']);
  });

  it('infers the missing letter from the code shape', () => {
    expect(parseCodes('01.001.001.005')).toEqual([{ full: 'B01.001.001.005', base: 'B01.001.001' }]);
    expect(full('06.08.007.004')).toEqual(['A06.08.007.004']);
  });

  it('keeps hospital-specific suffixes but shares the base', () => {
    const [c] = parseCodes('В01.003.001.1');
    expect(c).toEqual({ full: 'B01.003.001.1', base: 'B01.003.001' });
  });

  it('splits multiple codes in one cell', () => {
    expect(full('A06.09.007 / A06.09.007.002')).toEqual(['A06.09.007', 'A06.09.007.002']);
  });

  it('ignores internal price-list numbers and dates', () => {
    expect(parseCodes('01.10.05')).toEqual([]);
    expect(parseCodes('74-01')).toEqual([]);
    expect(parseCodes('1.1')).toEqual([]);
    expect(parseCodes('29.07.2026')).toEqual([]);
    expect(parseCodes(null)).toEqual([]);
  });

  it('measures code-likeness of a column', () => {
    expect(codeLikeness(['B01.001.001', 'A16.20.001', null, 'текст'])).toBeCloseTo(2 / 3);
  });
});

describe('parsePrice', () => {
  it.each([
    ['1 800,00', 1800],
    ['2500', 2500],
    [2500, 2500],
    ['3\u00A0500,50', 3500.5],
    ['1,800.00', 1800],
    ['12 000 руб.', 12000],
    ['1.500', 1500],
    ['672,00', 672],
  ])('parses %s', (raw, expected) => expect(parsePrice(raw)).toBe(expected));

  it.each([['1 2=500,00'], ['договорная'], ['20000-'], [''], [null], [0], [-5], ['74-01']])('rejects %s', (raw) =>
    expect(parsePrice(raw)).toBeNull(),
  );
});

describe('text similarity', () => {
  it('ranks same services higher', () => {
    const a = 'Прием (осмотр, консультация) врача-невролога первичный';
    expect(similarity(a, 'Прием врача-невролога, первичный')).toBeGreaterThan(
      similarity(a, 'Прием врача-кардиолога, повторный'),
    );
  });

  it('finds candidates by name', () => {
    const idx = new NameIndex(['Кольпоскопия', 'Удаление кисты яичника', 'Рентгенография локтевого сустава'], (s) => s);
    expect(idx.search('Рентгенография локтевого сустава (2 проекции)', 3, 0.3)[0].item).toBe(
      'Рентгенография локтевого сустава',
    );
  });

  it('matches column headers with document titles', () => {
    expect(sharesStem('Мариинская', 'СПб ГБУЗ «Городская Мариинская больница»')).toBe(1);
    expect(sharesStem('26 больница', 'СПб ГБУЗ «Городская больница № 26»')).toBe(1);
    expect(sharesStem('26 больница', 'Городская больница № 126')).toBe(0);
    expect(sharesStem('Георгиевская', 'Городская больница Святого Великомученика Георгия')).toBe(1);
  });
});

describe('google helpers', () => {
  it('parses Google links', () => {
    expect(
      parseGoogleLink('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit#gid=42'),
    ).toEqual({
      type: 'sheet',
      id: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345',
      gid: '42',
    });
    expect(parseGoogleLink('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/view')?.type).toBe(
      'file',
    );
    expect(parseGoogleLink('https://example.com/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345')).toBeNull();
    expect(publicExportUrl({ type: 'sheet', id: 'X', gid: '5' })).toContain('format=csv&gid=5');
  });

  it('converts column indexes to letters', () => {
    expect([0, 25, 26, 701].map(columnLetter)).toEqual(['A', 'Z', 'AA', 'ZZ']);
  });
});

describe('stemming', () => {
  it('aligns inflected forms but keeps different words apart', () => {
    expect(similarity('Электроэнцефалография', 'Электросон')).toBe(0);
    expect(similarity('Ректосигмоидоскопия', 'Ректоскопия')).toBe(0);
    expect(similarity('Прием врача-невролога первичный', 'Осмотр врачом-неврологом первичный')).toBeGreaterThan(0.6);
  });
});
