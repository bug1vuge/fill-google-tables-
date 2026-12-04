import { describe, expect, it } from 'vitest';
import { checkAttributes, checkPriceRatio, specialistMarkers, visitType } from '../src/core/matching/attributes';
import { applyChecks, planMatches, verifyUncertain } from '../src/core/matching/match';
import { parseCodes } from '../src/core/matching/codes';
import type { MatchResult, SourceRecord, TargetPlan, TargetRow } from '../src/core/types';
import { mockClient, userText } from './helpers';

const rec = (name: string, price: number, code = 'B01.023.001'): SourceRecord => ({
  id: name,
  sourceId: 's',
  rawCode: code,
  codes: parseCodes(code),
  name,
  price,
});
const row = (name: string, referencePrice: number | null = null, code = 'B01.023.001'): TargetRow => ({
  rowNumber: 2,
  rawCode: code,
  codes: parseCodes(code),
  name,
  existing: {},
  referencePrice,
});

describe('service attributes', () => {
  it('detects visit type and specialist categories', () => {
    expect(visitType('Прием врача-невролога первичный')).toBe('primary');
    expect(visitType('Осмотр (консультация) врача повторный')).toBe('repeat');
    expect(visitType('Кольпоскопия')).toBeNull();
    expect([...specialistMarkers('Прием (зав.отделения, кмн)')].sort()).toEqual(['head', 'phd']);
    expect([...specialistMarkers('Прием (Доктора медицинских наук, Ушкац А.К.)')].sort()).toEqual(['dsc', 'named']);
    expect([...specialistMarkers('Прием врача (д.м.н./к.м.н./зав.отд./высш.кат.)')].sort()).toEqual([
      'dsc',
      'head',
      'highcat',
      'phd',
    ]);
  });

  it('rejects primary vs repeat and doubts category mismatches', () => {
    expect(checkAttributes('Прием невролога первичный', 'Прием невролога повторный')).toMatchObject({
      severity: 'reject',
    });
    expect(
      checkAttributes('Прием невролога первичный (зав. отделением)', 'Амбулаторный прием невролога, первичный'),
    ).toMatchObject({
      severity: 'doubt',
    });
    expect(checkAttributes('Прием невролога первичный (для юр лиц)', 'Прием невролога первичный (КМН)')).toMatchObject({
      severity: 'doubt',
    });
    expect(
      checkAttributes('Прием онколога повторный (кмн)', 'Прием онколога повторный (д.м.н., Ушкац А.К.)'),
    ).toMatchObject({
      severity: 'doubt',
    });
    expect(checkAttributes('Прием (зав.отделения, кмн)', 'Прием (КМН, заведующего отделением)').ok).toBe(true);
    expect(
      checkAttributes('Прием хирурга (доктор медицинских наук, профессор)', 'Прием хирурга (д.м.н./к.м.н.)').ok,
    ).toBe(true);
    expect(checkAttributes('Кольпоскопия (шейки матки)', 'Кольпоскопия').ok).toBe(true);
  });

  it('flags prices that differ several times from ours', () => {
    expect(checkPriceRatio(26000, 2000)).toMatchObject({ ok: false, severity: 'doubt' });
    expect(checkPriceRatio(2500, 3000).ok).toBe(true);
    expect(checkPriceRatio(null, 3000).ok).toBe(true);
  });

  it('turns failed checks into suggestions or rejections', () => {
    const base: MatchResult = {
      rowNumber: 2,
      columnIndex: 4,
      record: rec('Транскраниальная магнитная стимуляция', 2000),
      confidence: 'medium',
      method: 'llm-code',
      reason: 'похоже',
      candidatesConsidered: 1,
    };
    expect(applyChecks(base, row('Транскраниальная магнитная стимуляция (курс)', 26000))).toMatchObject({
      confidence: 'low',
      review: expect.stringMatching(/13,0 раза/),
    });
    expect(applyChecks({ ...base, record: rec('Прием повторный', 2000) }, row('Прием первичный', 2500))).toMatchObject({
      record: null,
      method: 'none',
    });
  });
});

describe('matching safeguards', () => {
  const plan: TargetPlan = {
    sheetName: 'x',
    headerRow: 1,
    codeColumn: 0,
    nameColumn: 1,
    fillColumns: [{ index: 4, header: 'H' }],
    mapping: { 4: ['s'] },
  };

  it('never offers repeat visits as candidates for a primary one', () => {
    const { pending } = planMatches(
      [row('Прием врача-невролога первичный (зав. отделением)')],
      plan,
      { s: [rec('Прием врача-невролога повторный', 1500), rec('Прием врача-невролога первичный', 2000)] },
      { nameFallback: false, overwrite: false },
    );
    expect(pending[0].candidates.map((c) => c.name)).toEqual(['Прием врача-невролога первичный']);
  });

  it('does not auto-accept an exact code when the price is implausible', () => {
    const { decided, pending } = planMatches(
      [row('Удаление кисты яичника', 100000, 'A16.20.001')],
      plan,
      { s: [rec('Удаление кисты яичника', 10000, 'A16.20.001')] },
      { nameFallback: false, overwrite: false },
    );
    expect(decided).toHaveLength(0);
    expect(pending).toHaveLength(1);
  });

  it('double-checks medium matches with a second LLM opinion', async () => {
    const { client, requests } = mockClient((req) => {
      const t = userText(req);
      const verdicts = [...t.matchAll(/\[(P\d+)\] НАША: ([^\n(]+)/g)].map((m) => ({
        pair_id: m[1],
        verdict:
          m[2].includes('РХПГ') || m[2].includes('Аппендэктомия')
            ? 'similar'
            : m[2].includes('Криомассаж')
              ? 'different'
              : 'same',
        difference: m[2].includes('РХПГ') ? 'composition' : m[2].includes('Криомассаж') ? 'other' : 'none',
        reason: 'тест',
      }));
      return { tool: 'submit_verdicts', input: { verdicts } };
    });
    const mk = (n: number, target: string, source: string): [MatchResult, TargetRow] => [
      {
        rowNumber: n,
        columnIndex: 4,
        record: rec(source, 1000),
        confidence: 'medium',
        method: 'llm-code',
        reason: 'ИИ',
        candidatesConsidered: 1,
      },
      { ...row(target), rowNumber: n },
    ];
    const pairs = [
      mk(2, 'РХПГ с папиллосфинктеротомией', 'РХПГ'),
      mk(3, 'Криомассаж кожи', 'Криосауна'),
      mk(4, 'Прием уролога повторный', 'Амбулаторный прием уролога, повторный'),
      mk(
        5,
        'Аппендэктомия (лапароскопическая) 2 категории сложности',
        'Аппендэктомия с использованием видеоэндоскопических технологий',
      ),
    ];
    const out = await verifyUncertain(
      pairs.map((p) => p[0]),
      new Map(pairs.map(([r, t]) => [`${r.rowNumber}:4`, t])),
      { 4: 'Мариинская' },
      { client, nameFallback: false, overwrite: false },
    );
    expect(out.map((r) => [r.rowNumber, r.confidence])).toEqual([
      [2, 'low'],
      [3, null],
      [4, 'medium'],
      [5, 'medium'], // "similar" without a named difference is not a reason to drop the match
    ]);
    expect(requests[0].tool_choice).toEqual({ type: 'tool', name: 'submit_verdicts' });
  });
});

describe('second pass and recall', () => {
  it('re-examines rows left empty when a plausible candidate exists', async () => {
    const { client, requests } = mockClient((req) => {
      const t = userText(req);
      const second = t.includes('ПОВТОРНЫЙ АНАЛИЗ');
      const ids = [...t.matchAll(/### (T\d+):/g)].map((m) => m[1]);
      return {
        tool: 'submit_matches',
        input: {
          matches: ids.map((id) => ({
            target_id: id,
            candidate_id: second ? `${id}-1` : null,
            confidence: 'high',
            reason: second ? 'та же услуга' : 'не уверен',
          })),
        },
      };
    });
    const { resolveWithLlm } = await import('../src/core/matching/match');
    const target = { ...row('Общий массаж медицинский (3 массажные единицы)', 1520, 'A21.01.001'), rowNumber: 7 };
    const out = await resolveWithLlm(
      [
        {
          row: target,
          columnIndex: 4,
          candidates: [rec('Массаж медицинский (3 единицы 30 минут)', 1500, 'A21.01.001')],
          via: 'code',
        },
      ],
      { 4: '26 больница' },
      { client, nameFallback: false, overwrite: false },
    );
    expect(out[0]).toMatchObject({ confidence: 'high', record: { price: 1500 } });
    expect(out[0].reason).toMatch(/Повторный анализ/);
    expect(requests.filter((r) => userText(r).includes('ПОВТОРНЫЙ АНАЛИЗ'))).toHaveLength(1);
  });

  it('asks again for codes the model skipped', async () => {
    const { extractRecords } = await import('../src/core/sources/extract');
    const text =
      'B01.003.001 | Осмотр анестезиологом первичный | 3000,00\nB01.003.002 | Осмотр анестезиологом повторный | 2000,00';
    const { client, requests } = mockClient((req) => {
      const t = userText(req);
      if (t.includes('были пропущены строки'))
        return {
          tool: 'record_rows',
          input: { rows: [{ code: 'B01.003.002', name: 'Осмотр анестезиологом повторный', price: 2000 }] },
        };
      return {
        tool: 'record_rows',
        input: { rows: [{ code: 'B01.003.001', name: 'Осмотр анестезиологом первичный', price: 3000 }] },
      };
    });
    const report = await extractRecords(
      { kind: 'pdf', grids: [], imageChunks: [], preview: '', textChunks: [{ label: 'стр. 1', text }] },
      's',
      { client },
    );
    expect(report.records.map((r) => r.price)).toEqual([3000, 2000]);
    expect(userText(requests[1])).toContain('B01.003.002');
    expect(report.warnings.join()).toMatch(/дочитано 1/);
  });
});

describe('name-only matches', () => {
  it('never trusts a match across different nomenclature codes as high', async () => {
    const { client } = mockClient((req) => {
      const ids = [...userText(req).matchAll(/### (T\d+):/g)].map((m) => m[1]);
      if (req.tools?.[0]?.name === 'submit_verdicts')
        return {
          tool: 'submit_verdicts',
          input: {
            verdicts: [{ pair_id: 'P1', verdict: 'different', difference: 'method', reason: 'разные процедуры' }],
          },
        };
      return {
        tool: 'submit_matches',
        input: {
          matches: ids.map((id) => ({ target_id: id, candidate_id: `${id}-1`, confidence: 'high', reason: 'похоже' })),
        },
      };
    });
    const { resolveWithLlm } = await import('../src/core/matching/match');
    const out = await resolveWithLlm(
      [
        {
          row: {
            ...row('Гальванизация при заболеваниях периферической нервной системы', 450, 'A17.24.002'),
            rowNumber: 9,
          },
          columnIndex: 4,
          candidates: [
            rec(
              'Электрофорез лекарственных препаратов при заболеваниях периферической нервной системы',
              700,
              'A17.24.005',
            ),
          ],
          via: 'name',
        },
      ],
      { 4: '26 больница' },
      { client, nameFallback: true, overwrite: false },
    );
    expect(out[0].record).toBeNull(); // downgraded to medium → verified → rejected
  });
});

describe('qualifier check', () => {
  it.each([
    ['Уретероскопия (стентирование МВП)', 'Уретероскопия', false],
    ['Внутривенная урография (экскреторная)', 'Внутривенная КТ урография', false],
    [
      'Удаление поверхностных вен нижней конечности (с помощью хирургического лазера)',
      'Удаление поверхностных вен нижней конечности',
      false,
    ],
    ['Ультразвуковое лечение кожи (2 поля)', 'Ультразвуковое лечение кожи', false],
    [
      'Электронейромиография стимуляционная одного нерва (двух нервов)',
      'Электронейромиография стимуляционная одного нерва',
      false,
    ],
    ['Наложение шины при переломах костей', 'Наложение шины при переломах костей (челюстей)', false],
    [
      'Исследование уровня свободного и связанного билирубина в крови',
      'Исследование уровня прямого билирубина в крови',
      false,
    ],
    [
      'Аппендэктомия (лапароскопическая) 1 категории сложности',
      'Аппендэктомия с использованием видеоэндоскопических технологий',
      true,
    ],
    [
      'Компьютерная томография органов малого таза у женщин с контрастированием',
      'КТ таза с болюсным внутривенным контрастированием',
      true,
    ],
    ['КТ органов брюшной полости (без контрастирования)', 'Компьютерная томография органов брюшной полости', true],
    ['Электростимуляция мышц (2 поля)', 'Электростимуляция мышц (2-3 зоны воздействия за 1 процедуру)', true],
    [
      'Рентгенография тазобедренного сустава (2 проекции)',
      'Рентгенография тазобедренного сустава в двух проекциях',
      true,
    ],
    ['Рентгенография кисти (2 проекции)', 'Рентгенография кисти руки', true],
    ['Стентирование желчных протоков под видеоэндоскопическим контролем', 'Стентирование желчных протоков', true],
  ])('%s ↔ %s → ok=%s', async (ours, theirs, ok) => {
    const { checkQualifiers } = await import('../src/core/matching/attributes');
    expect(checkQualifiers(ours, theirs).ok).toBe(ok);
  });
});
