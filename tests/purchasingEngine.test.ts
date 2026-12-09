import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Decimal } from '../src/shared/engine/decimal.ts';
import {
  PurchasingError,
  compareOffers,
  comparableUnit,
  effectivePricePerBase,
  fromBase,
  inventoryValue,
  movementDelta,
  priceForIngredientFormat,
  purchaseLineAmounts,
  purchaseTotals,
  stockStatus,
  toBase,
} from '../src/shared/engine/purchasing.ts';
import {
  isValidDate,
  validateMinStockInput,
  validateMovementInput,
  validatePurchaseInput,
  validateSupplierInput,
  validateVoidInput,
} from '../src/shared/validationPurchasing.ts';

const D = (v: string | number) => Decimal.parse(v);
const ID = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';

// ───────── Unidades base ─────────

test('toBase / fromBase convierten sin pérdida entre kg, g, l y docenas', () => {
  assert.equal(toBase(D('2.5'), 'kg').toString(), '2500');
  assert.equal(fromBase(D('500'), 'kg').toString(), '0.5');
  assert.equal(toBase(D('2'), 'docena').toString(), '24');
  assert.equal(toBase(D('1.5'), 'l').toString(), '1500');
  assert.equal(comparableUnit('mass'), 'kg');
  assert.equal(comparableUnit('volume'), 'l');
  assert.equal(comparableUnit('count'), 'ud');
});

// ───────── Estado del stock ─────────

test('stockStatus: sin existencias, bajo (≤ mínimo) y correcto', () => {
  assert.equal(stockStatus(D(0), D(100)), 'out');
  assert.equal(stockStatus(D(-5), D(0)), 'out');
  assert.equal(stockStatus(D(100), D(100)), 'low'); // llegar al mínimo ya es stock bajo
  assert.equal(stockStatus(D(99), D(100)), 'low');
  assert.equal(stockStatus(D(101), D(100)), 'ok');
  assert.equal(stockStatus(D(1), D(0)), 'ok'); // sin mínimo definido nunca es "bajo"
});

test('inventoryValue: existencias × precio de compra por unidad base; negativas valen 0', () => {
  // 12 € por 5 kg = 2,40 €/kg → 3 kg valen 7,20 €
  const base = { purchasePrice: D(12), purchaseQuantity: D(5), purchaseUnit: 'kg' as const };
  assert.equal(inventoryValue({ ...base, stockBase: D(3000) }).toString(), '7.2');
  assert.equal(inventoryValue({ ...base, stockBase: D(0) }).toString(), '0');
  assert.equal(inventoryValue({ ...base, stockBase: D(-500) }).toString(), '0');
  assert.throws(() => inventoryValue({ ...base, purchaseQuantity: D(0), stockBase: D(1) }), PurchasingError);
});

// ───────── Movimientos ─────────

test('movementDelta: entradas, salidas, mermas, ajustes y correcciones', () => {
  const cur = D(1000);
  assert.equal(movementDelta({ type: 'purchase_in', quantityBase: D(500), currentStockBase: cur }).toString(), '500');
  assert.equal(movementDelta({ type: 'manual_out', quantityBase: D(200), currentStockBase: cur }).toString(), '-200');
  assert.equal(movementDelta({ type: 'waste', quantityBase: D(50), currentStockBase: cur }).toString(), '-50');
  assert.equal(movementDelta({ type: 'void_reversal', quantityBase: D(500), currentStockBase: cur }).toString(), '-500');
  assert.equal(movementDelta({ type: 'adjustment', quantityBase: D(30), direction: 'in', currentStockBase: cur }).toString(), '30');
  assert.equal(movementDelta({ type: 'adjustment', quantityBase: D(30), direction: 'out', currentStockBase: cur }).toString(), '-30');
  // corrección: cantidad = recuento real; variación = recuento − existencias
  assert.equal(movementDelta({ type: 'correction', quantityBase: D(800), currentStockBase: cur }).toString(), '-200');
  assert.equal(movementDelta({ type: 'correction', quantityBase: D(1500), currentStockBase: cur }).toString(), '500');
  assert.equal(movementDelta({ type: 'correction', quantityBase: D(0), currentStockBase: cur }).toString(), '-1000');
});

test('movementDelta rechaza cantidades no válidas y ajustes sin sentido', () => {
  const cur = D(1000);
  assert.throws(() => movementDelta({ type: 'manual_out', quantityBase: D(0), currentStockBase: cur }), PurchasingError);
  assert.throws(() => movementDelta({ type: 'waste', quantityBase: D(-1), currentStockBase: cur }), PurchasingError);
  assert.throws(() => movementDelta({ type: 'adjustment', quantityBase: D(5), currentStockBase: cur }), PurchasingError);
  assert.throws(() => movementDelta({ type: 'correction', quantityBase: D(-1), currentStockBase: cur }), PurchasingError);
});

// ───────── Importes de compra ─────────

test('purchaseLineAmounts: descuento e IVA redondeados al céntimo', () => {
  // 10 kg × 2,50 € = 25,00; −10 % = 22,50; IVA 10 % = 2,25; total 24,75
  const a = purchaseLineAmounts({ quantity: D(10), unitPrice: D('2.5'), discountPct: D(10), vatPct: D(10) });
  assert.deepEqual(
    [a.gross, a.discount, a.net, a.vat, a.total].map(String),
    ['25', '2.5', '22.5', '2.25', '24.75'],
  );
  // redondeo: 3 × 0,333 = 0,999 → 1,00
  const b = purchaseLineAmounts({ quantity: D(3), unitPrice: D('0.333'), discountPct: D(0), vatPct: D(21) });
  assert.equal(b.net.toString(), '1');
  assert.equal(b.vat.toString(), '0.21');
});

test('purchaseLineAmounts valida entradas', () => {
  const ok = { quantity: D(1), unitPrice: D(1), discountPct: D(0), vatPct: D(10) };
  assert.throws(() => purchaseLineAmounts({ ...ok, quantity: D(0) }), PurchasingError);
  assert.throws(() => purchaseLineAmounts({ ...ok, unitPrice: D(-1) }), PurchasingError);
  assert.throws(() => purchaseLineAmounts({ ...ok, discountPct: D(101) }), PurchasingError);
  assert.throws(() => purchaseLineAmounts({ ...ok, vatPct: D(-1) }), PurchasingError);
});

test('purchaseTotals suma líneas ya redondeadas (como una factura)', () => {
  const l1 = purchaseLineAmounts({ quantity: D(10), unitPrice: D('2.5'), discountPct: D(0), vatPct: D(10) }); // 25 + 2,50
  const l2 = purchaseLineAmounts({ quantity: D(2), unitPrice: D('4.1'), discountPct: D(0), vatPct: D(4) }); // 8,20 + 0,33
  const t = purchaseTotals([l1, l2]);
  assert.equal(t.net.toString(), '33.2');
  assert.equal(t.vat.toString(), '2.83');
  assert.equal(t.total.toString(), '36.03');
});

// ───────── Precio efectivo y formato del ingrediente ─────────

test('precio efectivo por unidad base y precio en el formato del ingrediente', () => {
  // 2,50 €/kg con 10 % de descuento = 2,25 €/kg = 0,00225 €/g
  assert.equal(effectivePricePerBase(D('2.5'), D(10), 'kg').toString(), '0.00225');
  // el ingrediente se compra en formato "5 kg": 2,50 €/kg → 12,50 € por 5 kg
  const perBase = effectivePricePerBase(D('2.5'), D(0), 'kg');
  assert.equal(priceForIngredientFormat({ pricePerBase: perBase, purchaseQuantity: D(5), purchaseUnit: 'kg' }).toString(), '12.5');
  // precio expresado en g, formato en kg: 0,0025 €/g = 2,50 €/kg
  const g = effectivePricePerBase(D('0.0025'), D(0), 'g');
  assert.equal(priceForIngredientFormat({ pricePerBase: g, purchaseQuantity: D(1), purchaseUnit: 'kg' }).toString(), '2.5');
});

// ───────── Comparador ─────────

test('compareOffers: 12 € por 5 kg (2,40 €/kg) gana a 26,40 € por 10 kg (2,64 €/kg)', () => {
  const r = compareOffers([
    { label: 'B', price: D('26.40'), quantity: D(10), unit: 'kg' },
    { label: 'A', price: D(12), quantity: D(5), unit: 'kg' },
  ]);
  assert.ok(r.ok);
  assert.equal(r.comparableUnit, 'kg');
  assert.deepEqual(r.results.map((x) => x.label), ['A', 'B']);
  assert.equal(r.results[0]?.costPerComparable.toString(), '2.4');
  assert.equal(r.results[0]?.cheapest, true);
  assert.equal(r.results[1]?.costPerComparable.toString(), '2.64');
  assert.equal(r.results[1]?.cheapest, false);
  assert.equal(r.results[1]?.differencePct?.toString(), '10');
});

test('compareOffers: convierte formatos distintos (g frente a kg) y aplica descuentos', () => {
  const r = compareOffers([
    { label: 'Granel', price: D('3.20'), quantity: D(1000), unit: 'g' }, // 3,20 €/kg
    { label: 'Saco', price: D('3.50'), quantity: D(1), unit: 'kg', discountPct: D(20) }, // 2,80 €/kg
  ]);
  assert.ok(r.ok);
  assert.equal(r.results[0]?.label, 'Saco');
  assert.equal(r.results[0]?.costPerComparable.toString(), '2.8');
});

test('compareOffers: marca como más baratas las ofertas empatadas y detecta datos no válidos', () => {
  const tie = compareOffers([
    { label: 'A', price: D(10), quantity: D(5), unit: 'kg' },
    { label: 'B', price: D(20), quantity: D(10), unit: 'kg' },
  ]);
  assert.ok(tie.ok);
  assert.ok(tie.results.every((x) => x.cheapest));

  assert.equal(compareOffers([{ label: 'A', price: D(1), quantity: D(1), unit: 'kg' }]).ok, false);
  const mixed = compareOffers([
    { label: 'A', price: D(1), quantity: D(1), unit: 'kg' },
    { label: 'B', price: D(1), quantity: D(1), unit: 'l' },
  ]);
  assert.equal(mixed.ok, false);
  assert.match(mixed.ok ? '' : mixed.error, /distinto tipo/);
  assert.equal(compareOffers([{ label: 'A', price: D(1), quantity: D(0), unit: 'kg' }, { label: 'B', price: D(1), quantity: D(1), unit: 'kg' }]).ok, false);
  assert.equal(compareOffers([{ label: 'A', price: D(-1), quantity: D(1), unit: 'kg' }, { label: 'B', price: D(1), quantity: D(1), unit: 'kg' }]).ok, false);
});

// ───────── Validación ─────────

test('isValidDate rechaza fechas imposibles', () => {
  assert.equal(isValidDate('2026-12-05'), true);
  assert.equal(isValidDate('2026-02-30'), false);
  assert.equal(isValidDate('2026-13-01'), false);
  assert.equal(isValidDate('05/12/2026'), false);
  assert.equal(isValidDate(20261205), false);
});

test('validateSupplierInput: solo el nombre es obligatorio; CIF/NIF opcional y normalizado', () => {
  const min = validateSupplierInput({ name: '  Frutas Pepe ' });
  assert.ok(min.ok);
  assert.equal(min.value.name, 'Frutas Pepe');
  assert.equal(min.value.taxId, null);
  assert.equal(min.value.active, true);

  const full = validateSupplierInput({ name: 'X', taxId: 'b-12 345.678'.replace('.', ''), email: 'a@b.es', phone: '+34 600 000 000', active: false });
  assert.ok(full.ok);
  assert.equal(full.value.taxId, 'B12345678');
  assert.equal(full.value.active, false);

  assert.equal(validateSupplierInput({ name: '' }).ok, false);
  assert.equal(validateSupplierInput(null).ok, false);
  const bad = validateSupplierInput({ name: 'X', email: 'no-es-email', phone: 'abc', taxId: '!!' });
  assert.ok(!bad.ok);
  assert.deepEqual(Object.keys(bad.errors).sort(), ['email', 'phone', 'taxId']);
});

const goodLine = { ingredientId: ID, quantity: '10', unit: 'kg', unitPrice: '2.5', discountPct: '0', vatPct: '10' };

test('validatePurchaseInput: válida, y con contexto comprueba existencia y compatibilidad de unidades', () => {
  const body = { supplierId: ID2, date: '2026-12-05', documentNumber: ' F-1 ', lines: [goodLine] };
  const v = validatePurchaseInput(body, { ingredientUnits: new Map([[ID, 'kg' as const]]) });
  assert.ok(v.ok);
  assert.equal(v.value.documentNumber, 'F-1');

  const incompat = validatePurchaseInput(body, { ingredientUnits: new Map([[ID, 'l' as const]]) });
  assert.ok(!incompat.ok);
  assert.ok(incompat.errors['lines.0.unit']);
  const missing = validatePurchaseInput(body, { ingredientUnits: new Map() });
  assert.ok(!missing.ok);
  assert.equal(missing.errors['lines.0.ingredientId'], 'El ingrediente no existe');
});

test('validatePurchaseInput rechaza fecha, cantidades, descuentos, IVA y líneas repetidas no válidos', () => {
  const base = { supplierId: ID2, date: '2026-12-05', lines: [goodLine] };
  assert.ok(!validatePurchaseInput({ ...base, date: '2026-02-30' }).ok);
  assert.ok(!validatePurchaseInput({ ...base, supplierId: '' }).ok);
  assert.ok(!validatePurchaseInput({ ...base, lines: [] }).ok);
  assert.ok(!validatePurchaseInput({ ...base, lines: [{ ...goodLine, quantity: '0' }] }).ok);
  assert.ok(!validatePurchaseInput({ ...base, lines: [{ ...goodLine, quantity: '-3' }] }).ok);
  assert.ok(!validatePurchaseInput({ ...base, lines: [{ ...goodLine, unitPrice: '-1' }] }).ok);
  assert.ok(!validatePurchaseInput({ ...base, lines: [{ ...goodLine, discountPct: '101' }] }).ok);
  assert.ok(!validatePurchaseInput({ ...base, lines: [{ ...goodLine, vatPct: '15' }] }).ok);
  assert.ok(!validatePurchaseInput({ ...base, lines: [{ ...goodLine, unit: 'parsec' }] }).ok);
  const dup = validatePurchaseInput({ ...base, lines: [goodLine, goodLine] });
  assert.ok(!dup.ok);
  assert.ok(dup.errors['lines.1.ingredientId']);
  // descuento y precio opcionales: descuento 0 por defecto, precio 0 permitido (regalo/muestra)
  const free = validatePurchaseInput({ ...base, lines: [{ ...goodLine, discountPct: undefined, unitPrice: '0' }] });
  assert.ok(free.ok);
  assert.equal(free.value.lines[0]?.discountPct, '0');
});

test('validateMovementInput: motivo, dirección y autorización de negativos', () => {
  const ok = validateMovementInput({ type: 'manual_out', quantity: '2', unit: 'kg' }, 'kg');
  assert.ok(ok.ok);
  assert.equal(ok.value.reason, null); // la salida manual no exige motivo

  assert.ok(!validateMovementInput({ type: 'waste', quantity: '1', unit: 'kg' }, 'kg').ok); // merma exige motivo
  assert.ok(validateMovementInput({ type: 'waste', quantity: '1', unit: 'kg', reason: 'Caducado' }, 'kg').ok);
  assert.ok(!validateMovementInput({ type: 'adjustment', quantity: '1', unit: 'kg', reason: 'x' }, 'kg').ok); // falta dirección
  assert.ok(validateMovementInput({ type: 'adjustment', quantity: '1', unit: 'kg', reason: 'x', direction: 'in' }, 'kg').ok);
  assert.ok(!validateMovementInput({ type: 'correction', quantity: '5', unit: 'kg' }, 'kg').ok); // corrección exige motivo
  assert.ok(validateMovementInput({ type: 'correction', quantity: '0', unit: 'kg', reason: 'Inventario' }, 'kg').ok); // recuento 0 válido
  assert.ok(!validateMovementInput({ type: 'manual_out', quantity: '0', unit: 'kg' }, 'kg').ok);
  assert.ok(!validateMovementInput({ type: 'purchase_in', quantity: '1', unit: 'kg' }, 'kg').ok); // entradas solo por compra
  assert.ok(!validateMovementInput({ type: 'manual_out', quantity: '1', unit: 'l' }, 'kg').ok); // unidad de otro tipo

  const neg = validateMovementInput({ type: 'manual_out', quantity: '1', unit: 'kg', allowNegative: true }, 'kg');
  assert.ok(!neg.ok);
  assert.ok(neg.errors.negativeReason);
  assert.ok(validateMovementInput({ type: 'manual_out', quantity: '1', unit: 'kg', allowNegative: true, negativeReason: 'Entrega sin albarán' }, 'kg').ok);

  assert.ok(!validateMovementInput({ type: 'manual_out', quantity: '1', unit: 'kg', idempotencyKey: 'corta' }, 'kg').ok);
  assert.ok(validateMovementInput({ type: 'manual_out', quantity: '1', unit: 'kg', idempotencyKey: 'clave-valida-123' }, 'kg').ok);
});

test('validateMinStockInput y validateVoidInput', () => {
  const m = validateMinStockInput({ minStock: '2.5', unit: 'kg' }, 'kg');
  assert.ok(m.ok);
  assert.ok(validateMinStockInput({ minStock: '0', unit: 'kg' }, 'kg').ok);
  assert.ok(!validateMinStockInput({ minStock: '-1', unit: 'kg' }, 'kg').ok);
  assert.ok(!validateMinStockInput({ minStock: '1', unit: 'l' }, 'kg').ok);

  assert.ok(!validateVoidInput({}).ok); // el motivo es obligatorio
  assert.ok(validateVoidInput({ reason: 'Albarán duplicado' }).ok);
  assert.ok(!validateVoidInput({ reason: 'x', allowNegative: true }).ok);
});
