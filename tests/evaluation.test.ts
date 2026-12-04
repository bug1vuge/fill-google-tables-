import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  evaluateWorkbook,
  goldToKnowledge,
  importReviewedComparison,
  splitGold,
  splitNamePrice,
} from '../src/core/evaluation';

async function xlsx(build: (wb: ExcelJS.Workbook) => void): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  build(wb);
  return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

const review = () =>
  xlsx((wb) => {
    const ws = wb.addWorksheet('Спорные клетки');
    ws.addRow([
      '№',
      'Случай',
      'Больница',
      'Услуга ГВВ [код]',
      'Что поставили они — цена',
      'Что поставили мы — цена',
      'Итог проверки',
      'Почему',
    ]);
    ws.addRow([
      1,
      'Цены разные',
      'Мариинская',
      '[В01.023.001] Прием врача-невролога первичный',
      'Прием невролога (КМН) — 3 300',
      'Прием невролога, первичный — 2 100',
      'Права наша таблица',
      'без категории',
    ]);
    ws.addRow([
      2,
      'Нашли только они',
      'Мариинская',
      '[A24.01.005] Криомассаж кожи',
      'Криосауна — 1000',
      '',
      'У них похожая услуга, но не та же',
      '',
    ]);
    ws.addRow([
      3,
      'Нашли только мы',
      'Мариинская',
      '[A16.20.001] Удаление кисты яичника',
      '',
      'Удаление кисты яичника — 25 000',
      'Мы правы, они пропустили',
      '',
    ]);
    ws.addRow([
      4,
      'Нашли только мы',
      'Мариинская',
      '[A11.12.003] Инфузия до 1 часа',
      '',
      'Инфузия — 700',
      'У нас очень близкая услуга',
      '',
    ]);
  });

describe('reference reviews and evaluation', () => {
  it('parses "name — price" cells', () => {
    expect(splitNamePrice('Осмотр врача-физиотерапевта, повторный — 1 150')).toEqual({
      name: 'Осмотр врача-физиотерапевта, повторный',
      price: 1150,
    });
    expect(splitNamePrice('')).toBeNull();
  });

  it('imports verdicts and turns them into knowledge', async () => {
    const items = await importReviewedComparison(await review());
    expect(items.map((i) => i.expect.kind)).toEqual(['price', 'empty', 'price', 'close']);
    const kb = goldToKnowledge(items);
    expect(kb.map((e) => e.decision.kind)).toEqual(['match', 'reject', 'reject', 'match']);
    const { train, test } = splitGold(items, 0.5);
    expect(train.length + test.length).toBe(4);
    expect(splitGold(items, 0.5).train.map((i) => i.id)).toEqual(train.map((i) => i.id)); // deterministic
  });

  it('scores a filled workbook against the reference', async () => {
    const gold = await importReviewedComparison(await review());
    const result = await xlsx((wb) => {
      const ws = wb.addWorksheet('Лист1');
      ws.addRow(['Код услуги по номенклатуре', 'Наименование услуги', 'Цена, руб.', 'Мариинская']);
      ws.addRow(['В01.023.001', 'Прием врача-невролога первичный', 2500, 3300]); // wrong variant
      ws.addRow(['A24.01.005', 'Криомассаж кожи', 900, null]); // correctly empty
      ws.addRow(['A16.20.001', 'Удаление кисты яичника', 30000, null]); // held for review
      ws.addRow(['A11.12.003', 'Инфузия до 1 часа', 770, null]);
      const rep = wb.addWorksheet('Отчёт ИИ');
      rep.addRow([
        'Строка',
        'Код (наш)',
        'Наименование (наше)',
        'Столбец',
        'Цена в источнике',
        'Записано',
        'Уверенность',
        'Метод',
        'Код в источнике',
        'Наименование в источнике',
        'Раздел источника',
        'Где найдено',
        'Обоснование',
      ]);
      rep.addRow([
        4,
        'A16.20.001',
        'Удаление кисты яичника',
        'Мариинская',
        25000,
        'нет',
        'низкая',
        'ИИ по коду',
        '',
        'Удаление кисты яичника',
        '',
        '',
        'сомнение',
      ]);
    });
    const rep = await evaluateWorkbook(result, gold);
    expect(rep.lines.map((l) => l.outcome)).toEqual(['wrong', 'correct-empty', 'held', 'correct-empty']);
    expect(rep.notFound).toHaveLength(0);
  });
});
