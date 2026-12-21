import { Decimal } from './engine/decimal.ts';
import { areCompatible, UNITS, isUnitCode, type UnitCode } from './engine/units.ts';
import type { FieldErrors, PurchaseInput, PurchaseLineInput, SupplierInput } from './types.ts';
import { decimal, isRecord, LIMITS, text, unit, VAT_RATES, type Raw, type Validation } from './validation.ts';

/** Validación de proveedores, compras y movimientos de inventario (cliente y servidor). */

export const MOVEMENT_INPUT_TYPES = ['manual_out', 'waste', 'adjustment', 'correction'] as const;
export type MovementInputType = (typeof MOVEMENT_INPUT_TYPES)[number];

export const PURCHASE_LIMITS = { documentMax: 60, reasonMax: 300, notesMax: 1000, taxIdMin: 5, taxIdMax: 20, phoneMax: 30 } as const;

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^[0-9+()\-.\s]+$/;

/** Fecha real en formato YYYY-MM-DD (rechaza 2026-02-30). */
export function isValidDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function optionalText(raw: Raw, key: string, label: string, max: number, errors: FieldErrors): string | null {
  const t = text(raw, key, label, max, errors, false);
  return t === '' ? null : t;
}

function idempotencyKey(raw: Raw, errors: FieldErrors): string | null {
  const k = raw.idempotencyKey;
  if (k === undefined || k === null || k === '') return null;
  if (typeof k !== 'string' || !KEY_PATTERN.test(k)) {
    errors.idempotencyKey = 'La clave de la operación no es válida';
    return null;
  }
  return k;
}

// ───────────────────────── Proveedores ─────────────────────────

export function validateSupplierInput(input: unknown): Validation<SupplierInput> {
  const errors: FieldErrors = {};
  if (!isRecord(input)) return { ok: false, errors: { _: 'Datos no válidos' } };

  const name = text(input, 'name', 'El nombre comercial', LIMITS.nameMax, errors, true);
  const contactName = optionalText(input, 'contactName', 'La persona de contacto', LIMITS.nameMax, errors);
  const address = optionalText(input, 'address', 'La dirección', 240, errors);
  const notes = text(input, 'notes', 'Las observaciones', PURCHASE_LIMITS.notesMax, errors, false);

  // CIF/NIF: opcional y sin comprobar la letra de control (admite NIF, CIF, NIE y NIF-IVA extranjeros).
  let taxId: string | null = null;
  const taxRaw = optionalText(input, 'taxId', 'El CIF/NIF', 40, errors);
  if (taxRaw !== null) {
    const normalized = taxRaw.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-Z0-9]+$/.test(normalized) || normalized.length < PURCHASE_LIMITS.taxIdMin || normalized.length > PURCHASE_LIMITS.taxIdMax) {
      errors.taxId = `El CIF/NIF debe tener entre ${PURCHASE_LIMITS.taxIdMin} y ${PURCHASE_LIMITS.taxIdMax} letras o números`;
    } else taxId = normalized;
  }

  const phone = optionalText(input, 'phone', 'El teléfono', PURCHASE_LIMITS.phoneMax, errors);
  if (phone !== null && !PHONE_PATTERN.test(phone)) errors.phone = 'El teléfono solo puede llevar números, espacios y + - ( ) .';

  const email = optionalText(input, 'email', 'El correo electrónico', 160, errors);
  if (email !== null && !EMAIL_PATTERN.test(email)) errors.email = 'El correo electrónico no es válido';

  let active = true;
  if (input.active !== undefined) {
    if (typeof input.active !== 'boolean') errors.active = 'El estado no es válido';
    else active = input.active;
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { name, taxId, contactName, phone, email, address, notes, active } };
}

// ───────────────────────── Compras ─────────────────────────

export interface PurchaseValidationContext {
  /** id de ingrediente → su unidad de COMPRA. Si se da, se comprueba existencia y compatibilidad. */
  ingredientUnits?: ReadonlyMap<string, UnitCode>;
}

export function validatePurchaseInput(input: unknown, ctx: PurchaseValidationContext = {}): Validation<PurchaseInput> {
  const errors: FieldErrors = {};
  if (!isRecord(input)) return { ok: false, errors: { _: 'Datos no válidos' } };

  const supplierId = typeof input.supplierId === 'string' && /^[0-9a-f-]{36}$/.test(input.supplierId) ? input.supplierId : '';
  if (!supplierId) errors.supplierId = 'Elige un proveedor';

  if (!isValidDate(input.date)) errors.date = 'La fecha no es válida';
  const date = isValidDate(input.date) ? input.date : '';

  const documentNumber = optionalText(input, 'documentNumber', 'El número de factura o albarán', PURCHASE_LIMITS.documentMax, errors);
  const notes = text(input, 'notes', 'Las observaciones', PURCHASE_LIMITS.notesMax, errors, false);

  const lines: PurchaseLineInput[] = [];
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    errors.lines = 'Añade al menos un ingrediente a la compra';
  } else if (input.lines.length > LIMITS.linesMax) {
    errors.lines = `Una compra no puede tener más de ${LIMITS.linesMax} líneas`;
  } else {
    const seen = new Set<string>();
    input.lines.forEach((l: unknown, i: number) => {
      const key = `lines.${i}`;
      if (!isRecord(l) || typeof l.ingredientId !== 'string' || l.ingredientId === '') {
        errors[`${key}.ingredientId`] = 'Elige un ingrediente';
        return;
      }
      if (seen.has(l.ingredientId)) {
        errors[`${key}.ingredientId`] = 'Este ingrediente ya está en la compra; suma las cantidades en una sola línea';
      }
      seen.add(l.ingredientId);
      const quantity = decimal(l.quantity, `${key}.quantity`, 'La cantidad', errors, { min: 0, minExclusive: true, max: LIMITS.quantityMax });
      const unitPrice = decimal(l.unitPrice, `${key}.unitPrice`, 'El precio', errors, { min: 0, max: LIMITS.priceMax });
      const discountPct = decimal(l.discountPct ?? '0', `${key}.discountPct`, 'El descuento', errors, { min: 0, max: 100 });
      const vatDec = Decimal.tryParse(typeof l.vatPct === 'string' || typeof l.vatPct === 'number' ? l.vatPct : '');
      const vatPct = vatDec ? vatDec.toString() : '';
      if (!vatPct || !(VAT_RATES as readonly string[]).includes(vatPct)) errors[`${key}.vatPct`] = `El IVA debe ser uno de: ${VAT_RATES.join(' %, ')} %`;
      const lineUnit = unit(l, 'unit', 'La unidad', {});
      if (!lineUnit) {
        errors[`${key}.unit`] = 'La unidad no es válida';
        return;
      }
      if (ctx.ingredientUnits) {
        const base = ctx.ingredientUnits.get(l.ingredientId);
        if (!base) errors[`${key}.ingredientId`] = 'El ingrediente no existe';
        else if (!areCompatible(lineUnit, base)) {
          errors[`${key}.unit`] = `La unidad no es compatible con la del ingrediente (${UNITS[base].label.toLowerCase()})`;
        }
      }
      if (quantity !== '' && unitPrice !== '' && discountPct !== '' && vatPct !== '') {
        lines.push({ ingredientId: l.ingredientId, quantity, unit: lineUnit, unitPrice, discountPct, vatPct });
      }
    });
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const locationId = typeof input.locationId === 'string' && input.locationId !== '' ? input.locationId : null;
  return { ok: true, value: { locationId, supplierId, date, documentNumber, notes, lines } };
}

/** Clave de idempotencia y opción de recibir al guardar, que acompañan a una compra nueva. */
export function readPurchaseExtras(input: unknown): Validation<{ idempotencyKey: string | null; receiveNow: boolean }> {
  const errors: FieldErrors = {};
  if (!isRecord(input)) return { ok: false, errors: { _: 'Datos no válidos' } };
  const key = idempotencyKey(input, errors);
  if (input.receiveNow !== undefined && typeof input.receiveNow !== 'boolean') errors.receiveNow = 'Valor no válido';
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { idempotencyKey: key, receiveNow: input.receiveNow === true } };
}

// ───────────────────────── Movimientos ─────────────────────────

export interface MovementRequest {
  locationId?: string | null;
  type: MovementInputType;
  /** Siempre positiva. En `correction` es el recuento real. */
  quantity: string;
  unit: UnitCode;
  direction: 'in' | 'out' | null;
  reason: string | null;
  allowNegative: boolean;
  negativeReason: string | null;
  idempotencyKey: string | null;
}

/** `inventoryUnit` es la unidad de compra del ingrediente: la cantidad debe ser de su mismo tipo. */
export function validateMovementInput(input: unknown, inventoryUnit?: UnitCode): Validation<MovementRequest> {
  const errors: FieldErrors = {};
  if (!isRecord(input)) return { ok: false, errors: { _: 'Datos no válidos' } };

  const type = input.type;
  if (typeof type !== 'string' || !(MOVEMENT_INPUT_TYPES as readonly string[]).includes(type)) {
    errors.type = 'El tipo de movimiento no es válido';
  }
  const t = type as MovementInputType;

  const quantity = decimal(input.quantity, 'quantity', t === 'correction' ? 'El recuento' : 'La cantidad', errors, {
    min: 0,
    minExclusive: t !== 'correction',
    max: LIMITS.quantityMax,
  });

  const movementUnit = isUnitCode(input.unit) ? input.unit : null;
  if (!movementUnit) errors.unit = 'La unidad no es válida';
  else if (inventoryUnit && !areCompatible(movementUnit, inventoryUnit)) {
    errors.unit = `La unidad debe ser del mismo tipo que la del ingrediente (${UNITS[inventoryUnit].label.toLowerCase()})`;
  }

  let direction: 'in' | 'out' | null = null;
  if (t === 'adjustment') {
    if (input.direction === 'in' || input.direction === 'out') direction = input.direction;
    else errors.direction = 'Indica si el ajuste suma o resta existencias';
  }

  const reason = optionalText(input, 'reason', 'El motivo', PURCHASE_LIMITS.reasonMax, errors);
  if (t !== 'manual_out' && t && !reason && !errors.type) {
    errors.reason = t === 'waste' ? 'Indica el motivo de la merma' : 'Indica el motivo para que quede constancia';
  }

  let allowNegative = false;
  if (input.allowNegative !== undefined) {
    if (typeof input.allowNegative !== 'boolean') errors.allowNegative = 'Valor no válido';
    else allowNegative = input.allowNegative;
  }
  const negativeReason = optionalText(input, 'negativeReason', 'La explicación', PURCHASE_LIMITS.reasonMax, errors);
  if (allowNegative && !negativeReason) errors.negativeReason = 'Explica por qué se autorizan existencias negativas';

  const key = idempotencyKey(input, errors);

  if (Object.keys(errors).length > 0 || !movementUnit) return { ok: false, errors };
  const locationId = typeof input.locationId === 'string' && input.locationId !== '' ? input.locationId : null;
  return { ok: true, value: { locationId, type: t, quantity, unit: movementUnit, direction, reason, allowNegative, negativeReason, idempotencyKey: key } };
}

export function validateMinStockInput(input: unknown, inventoryUnit?: UnitCode): Validation<{ minStock: string; unit: UnitCode; locationId: string | null }> {
  const errors: FieldErrors = {};
  if (!isRecord(input)) return { ok: false, errors: { _: 'Datos no válidos' } };
  const minStock = decimal(input.minStock, 'minStock', 'El stock mínimo', errors, { min: 0, max: LIMITS.quantityMax });
  const u = isUnitCode(input.unit) ? input.unit : null;
  if (!u) errors.unit = 'La unidad no es válida';
  else if (inventoryUnit && !areCompatible(u, inventoryUnit)) errors.unit = 'La unidad debe ser del mismo tipo que la del ingrediente';
  if (Object.keys(errors).length > 0 || !u) return { ok: false, errors };
  const locationId = typeof input.locationId === 'string' && input.locationId !== '' ? input.locationId : null;
  return { ok: true, value: { minStock, unit: u, locationId } };
}

export function validateVoidInput(input: unknown): Validation<{ reason: string; allowNegative: boolean; negativeReason: string | null }> {
  const errors: FieldErrors = {};
  if (!isRecord(input)) return { ok: false, errors: { _: 'Datos no válidos' } };
  const reason = text(input, 'reason', 'El motivo de la anulación', PURCHASE_LIMITS.reasonMax, errors, true);
  const allowNegative = input.allowNegative === true;
  const negativeReason = optionalText(input, 'negativeReason', 'La explicación', PURCHASE_LIMITS.reasonMax, errors);
  if (allowNegative && !negativeReason) errors.negativeReason = 'Explica por qué se autorizan existencias negativas';
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { reason, allowNegative, negativeReason } };
}

export function validateReceiveInput(input: unknown): Validation<{ idempotencyKey: string | null }> {
  const errors: FieldErrors = {};
  const body = input === undefined || input === null ? {} : input;
  if (!isRecord(body)) return { ok: false, errors: { _: 'Datos no válidos' } };
  const key = idempotencyKey(body, errors);
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { idempotencyKey: key } };
}
