import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Decimal } from '../src/shared/engine/decimal.ts';
import { compatibleUnits, convert, IncompatibleUnitsError, isUnitCode } from '../src/shared/engine/units.ts';

const d = (v: string | number) => Decimal.parse(v);

test('masa: kg ↔ g', () => {
  assert.equal(convert(d('1.5'), 'kg', 'g').toString(), '1500');
  assert.equal(convert(d('250'), 'g', 'kg').toString(), '0.25');
});

test('volumen: l ↔ ml', () => {
  assert.equal(convert(d('0.75'), 'l', 'ml').toString(), '750');
  assert.equal(convert(d('30'), 'ml', 'l').toString(), '0.03');
});

test('conteo: docena ↔ ud', () => {
  assert.equal(convert(d('2'), 'docena', 'ud').toString(), '24');
  assert.equal(convert(d('6'), 'ud', 'docena').toString(), '0.5');
});

test('misma unidad: identidad', () => {
  assert.equal(convert(d('3.3'), 'kg', 'kg').toString(), '3.3');
});

test('unidades incompatibles lanzan error (no se convierte masa↔volumen↔conteo)', () => {
  assert.throws(() => convert(d('1'), 'kg', 'ml'), IncompatibleUnitsError);
  assert.throws(() => convert(d('1'), 'l', 'g'), IncompatibleUnitsError);
  assert.throws(() => convert(d('1'), 'ud', 'g'), IncompatibleUnitsError);
});

test('unidades compatibles y validación de código', () => {
  assert.deepEqual(compatibleUnits('g'), ['kg', 'g']);
  assert.deepEqual(compatibleUnits('ml'), ['l', 'ml']);
  assert.deepEqual(compatibleUnits('ud'), ['ud', 'docena']);
  assert.ok(isUnitCode('docena'));
  assert.ok(!isUnitCode('libra'));
  assert.ok(!isUnitCode(undefined));
});
