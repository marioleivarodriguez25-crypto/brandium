import { Decimal } from './engine/decimal.ts';
import { categoriesFor, PAYMENT_METHODS, type EntryKind, type PaymentMethod } from './engine/finance.ts';
import type { FieldErrors, FinanceEntryInput } from './types.ts';
import { decimal, isRecord, text, VAT_RATES, type Validation } from './validation.ts';
import { isValidDate, PURCHASE_LIMITS } from './validationPurchasing.ts';

/** Validación de apuntes de ingresos y gastos (cliente y servidor). */

export const FINANCE_LIMITS = { amountMax: 100_000_000, descriptionMax: 160 } as const;

export function validateFinanceEntryInput(input: unknown): Validation<FinanceEntryInput> {
  const errors: FieldErrors = {};
  if (!isRecord(input)) return { ok: false, errors: { _: 'Datos no válidos' } };

  const kind: EntryKind | '' = input.kind === 'income' || input.kind === 'expense' ? input.kind : '';
  if (!kind) errors.kind = 'Indica si es un ingreso o un gasto';

  if (!isValidDate(input.date)) errors.date = 'La fecha no es válida';
  const date = isValidDate(input.date) ? input.date : '';

  const category = typeof input.category === 'string' ? input.category.trim() : '';
  if (kind && !categoriesFor(kind).includes(category)) errors.category = 'Elige una categoría de la lista';
  else if (!kind && !category) errors.category = 'Elige una categoría';

  const description = text(input, 'description', 'La descripción', FINANCE_LIMITS.descriptionMax, errors, false);
  const net = decimal(input.net, 'net', 'El importe', errors, { min: 0, minExclusive: true, max: FINANCE_LIMITS.amountMax });
  if (net !== '' && (Decimal.parse(net).round(2).lte(0))) errors.net = 'El importe debe ser de al menos 0,01 €';

  const vatDec = Decimal.tryParse(typeof input.vatPct === 'string' || typeof input.vatPct === 'number' ? input.vatPct : '');
  const vatPct = vatDec ? vatDec.toString() : '';
  if (!vatPct || !(VAT_RATES as readonly string[]).includes(vatPct)) errors.vatPct = `El IVA debe ser uno de: ${VAT_RATES.join(' %, ')} %`;

  let paymentMethod: PaymentMethod | null = null;
  if (input.paymentMethod !== undefined && input.paymentMethod !== null && input.paymentMethod !== '') {
    if (typeof input.paymentMethod === 'string' && (PAYMENT_METHODS as readonly string[]).includes(input.paymentMethod)) paymentMethod = input.paymentMethod as PaymentMethod;
    else errors.paymentMethod = 'El método de pago no es válido';
  }

  const notes = text(input, 'notes', 'Las observaciones', PURCHASE_LIMITS.notesMax, errors, false);

  if (Object.keys(errors).length > 0 || !kind) return { ok: false, errors };
  const locationId = typeof input.locationId === 'string' && input.locationId !== '' ? input.locationId : null;
  return { ok: true, value: { locationId, kind, date, category, description, net: Decimal.parse(net).round(2).toString(), vatPct, paymentMethod, notes } };
}
