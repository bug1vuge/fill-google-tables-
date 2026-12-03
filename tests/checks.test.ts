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
        verdict: m[2].includes('РХПГ') ? 'similar' : m[2].includes('Криомассаж') ? 'different' : 'same',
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
    ]);
    expect(requests[0].tool_choice).toEqual({ type: 'tool', name: 'submit_verdicts' });
  });
});
