import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Decimal, DecimalError } from '../src/shared/engine/decimal.ts';

const d = (v: string | number) => Decimal.parse(v);

test('0,1 + 0,2 es exactamente 0,3 (en float daría 0.30000000000000004)', () => {
  assert.equal(d('0.1').add('0.2').toString(), '0.3');
  assert.ok(d('0.1').add('0.2').eq('0.3'));
  assert.notEqual(0.1 + 0.2, 0.3); // demuestra el problema que evitamos
});

test('acepta coma y punto decimales; rechaza basura', () => {
  assert.equal(d('1,5').toString(), '1.5');
  assert.equal(d(' 12.50 ').toString(), '12.5');
  assert.equal(d('-3').toString(), '-3');
  for (const bad of ['', 'abc', '1e5', '1.2.3', '--1', '12,', '.5']) {
    assert.throws(() => d(bad), DecimalError, `debería rechazar "${bad}"`);
  }
  assert.throws(() => d(Number.NaN), DecimalError);
  assert.throws(() => d(Infinity), DecimalError);
});

test('redondeo a mitad hacia fuera de cero (2,675 → 2,68; en float da 2,67)', () => {
  assert.equal(d('2.675').toFixed(2), '2.68');
  assert.equal(d('-2.675').toFixed(2), '-2.68');
  assert.equal(d('2.674').toFixed(2), '2.67');
  assert.equal(d('0.5').toFixed(0), '1');
});

test('no muestra "-0.00"', () => {
  assert.equal(d('-0.001').toFixed(2), '0.00');
});

test('multiplicación y división exactas en casos habituales', () => {
  assert.equal(d('12').div('4000').toString(), '0.003');
  assert.equal(d('0.003').mul('200').toString(), '0.6');
  assert.equal(d('10').div('1.1').mul('1.1').toFixed(2), '10.00');
});

test('división por cero lanza error', () => {
  assert.throws(() => d('1').div('0'), DecimalError);
});

test('comparaciones, suma de listas y signo', () => {
  assert.ok(d('2').gt('1.999999'));
  assert.ok(d('-1').isNegative());
  assert.ok(Decimal.ZERO.isZero());
  assert.equal(Decimal.sum([d('0.1'), d('0.2'), d('0.3')]).toString(), '0.6');
  assert.equal(Decimal.sum([]).toString(), '0');
});

test('toString y toFixed no pierden precisión con importes grandes', () => {
  assert.equal(d('123456789.123456789').toString(), '123456789.123456789');
  assert.equal(d('123456789.125').toFixed(2), '123456789.13');
});

test('más de 12 decimales se redondean, no se truncan ni fallan', () => {
  assert.equal(d('0.1234567890125').toString(), '0.123456789013');
});
