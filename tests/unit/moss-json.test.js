// Строгий разбор JSON в ответе MOSS-Audio.
//
// ЧТО ТУТ ПРОВЕРЯЕТСЯ.
//   1. Из ответа модели берётся валидный JSON — даже если он окружён
//      рассуждением или markdown-обёрткой.
//   2. Если валидного JSON нет — строгая ошибка с кодом moss-invalid-json,
//      а не undefined и не «примерно разобранный кусок».
//   3. «JSON валиден» не значит «JSON полезен»: обязательные поля проверяются.

import { describe, it, expect } from 'vitest';

import {
  MOSS_INVALID_JSON,
  MossJsonError,
  parseJsonStrict,
  requireFields,
  tryParseJson,
} from '../../server/deepdive/moss/json.js';

describe('строгий разбор JSON ответа MOSS', () => {
  it('чистый JSON разбирается как есть', () => {
    const value = parseJsonStrict('{"mix_issues":["muddy low end"],"mood":"dark"}');
    expect(value.mix_issues).toEqual(['muddy low end']);
    expect(value.mood).toBe('dark');
  });

  it('markdown-обёртка снимается, JSON внутри остаётся', () => {
    const text = '```json\n{"mix_issues":["harsh highs"]}\n```';
    expect(parseJsonStrict(text).mix_issues).toEqual(['harsh highs']);
  });

  it('рассуждение вокруг JSON не мешает: берётся сам объект', () => {
    const text = 'The mix sounds muddy. Here is my analysis: {"mix_issues":["muddy low end"]} Hope it helps!';
    expect(parseJsonStrict(text).mix_issues).toEqual(['muddy low end']);
  });

  it('строки с фигурными скобками внутри не разрушают разбор', () => {
    // Экранированные кавычки внутри строки — валидный JSON.
    const text = '{"note":"внутри {скобки} и \\"кавычки\\"","mix_issues":["boomy bass"]}';
    expect(parseJsonStrict(text).mix_issues).toEqual(['boomy bass']);
  });

  it('мусор вместо JSON даёт строгую ошибку с кодом, а не undefined', () => {
    expect(() => parseJsonStrict('модель не ответила текстом')).toThrow(MossJsonError);
    try {
      parseJsonStrict('модель не ответила текстом');
    } catch (err) {
      expect(err.code).toBe(MOSS_INVALID_JSON);
      expect(err.code).toBe('moss-invalid-json');
    }
  });

  it('частичный разбор не выдаётся за данные', () => {
    // Обрезанный JSON — это не данные: возвращать половину хуже, чем ничего.
    const result = tryParseJson('{"mix_issues": ["muddy low end"');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/moss-invalid-json/);
  });

  it('не объект и не массив — не «валидный ответ модели»', () => {
    const result = tryParseJson('42');
    expect(result.ok).toBe(false);
    const scalar = tryParseJson('"просто строка"');
    expect(scalar.ok).toBe(false);
  });

  it('обязательные поля проверяются: пустой объект — это «нет данных»', () => {
    const value = parseJsonStrict('{}');
    expect(() => requireFields(value, ['mix_issues'])).toThrow(/нет обязательных полей/);
    expect(requireFields({ mix_issues: [] }, ['mix_issues'])).toEqual({ mix_issues: [] });
  });
});
