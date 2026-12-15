import { Decimal } from './engine/decimal.ts';
import { areCompatible, isUnitCode, type UnitCode } from './engine/units.ts';
import type { FieldErrors, IngredientInput, RecipeInput, RecipeLine } from './types.ts';

/**
 * Validación de entradas. Compartida por servidor (autoritativa) y navegador (feedback inmediato).
 * Devuelve valores normalizados (decimales como texto con punto, textos recortados).
 */

export const VAT_RATES = ['0', '4', '10', '21'] as const;
export const DEFAULT_VAT_RATE = '10';
export const DEFAULT_TARGET_FOOD_COST = '30';

export const LIMITS = {
  nameMax: 120,
  categoryMax: 60,
  supplierMax: 120,
  descriptionMax: 1000,
  priceMax: 1_000_000,
  quantityMax: 10_000_000,
  servingsMax: 1000,
  linesMax: 80,
} as const;

export type Validation<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

export type Raw = Record<string, unknown>;

export function isRecord(v: unknown): v is Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function text(raw: Raw, key: string, label: string, max: number, errors: FieldErrors, required: boolean): string {
  const v = raw[key];
  if (v === undefined || v === null || v === '') {
    if (required) errors[key] = `${label} es obligatorio`;
    return '';
  }
  if (typeof v !== 'string') {
    errors[key] = `${label} no es válido`;
    return '';
  }
  const t = v.trim();
  if (required && t === '') errors[key] = `${label} es obligatorio`;
  if (t.length > max) errors[key] = `${label} no puede superar ${max} caracteres`;
  return t;
}

export function decimal(
  raw: unknown,
  key: string,
  label: string,
  errors: FieldErrors,
  opts: { min?: number; minExclusive?: boolean; max?: number; maxExclusive?: boolean },
): string {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    errors[key] = `${label} es obligatorio`;
    return '';
  }
  const parsed = typeof raw === 'string' || typeof raw === 'number' ? Decimal.tryParse(raw) : null;
  if (!parsed) {
    errors[key] = `${label} debe ser un número`;
    return '';
  }
  if (opts.min !== undefined) {
    const bad = opts.minExclusive ? parsed.lte(opts.min) : parsed.lt(opts.min);
    if (bad) {
      errors[key] = opts.minExclusive ? `${label} debe ser mayor que ${opts.min}` : `${label} no puede ser menor que ${opts.min}`;
      return '';
    }
  }
  if (opts.max !== undefined) {
    const bad = opts.maxExclusive ? parsed.gte(opts.max) : parsed.gt(opts.max);
    if (bad) {
      errors[key] = opts.maxExclusive ? `${label} debe ser menor que ${opts.max}` : `${label} no puede superar ${opts.max}`;
      return '';
    }
  }
  return parsed.toString();
}

export function unit(raw: Raw, key: string, label: string, errors: FieldErrors): UnitCode | null {
  const v = raw[key];
  if (!isUnitCode(v)) {
    errors[key] = `${label} no es válida`;
    return null;
  }
  return v;
}

export function validateIngredientInput(input: unknown): Validation<IngredientInput> {
  const errors: FieldErrors = {};
  if (!isRecord(input)) return { ok: false, errors: { _: 'Datos no válidos' } };

  const name = text(input, 'name', 'El nombre', LIMITS.nameMax, errors, true);
  const category = text(input, 'category', 'La categoría', LIMITS.categoryMax, errors, true);
  const supplierText = text(input, 'supplier', 'El proveedor', LIMITS.supplierMax, errors, false);
  const purchasePrice = decimal(input.purchasePrice, 'purchasePrice', 'El precio de compra', errors, {
    min: 0,
    max: LIMITS.priceMax,
  });
  const purchaseQuantity = decimal(input.purchaseQuantity, 'purchaseQuantity', 'La cantidad comprada', errors, {
    min: 0,
    minExclusive: true,
    max: LIMITS.quantityMax,
  });
  const purchaseUnit = unit(input, 'purchaseUnit', 'La unidad de compra', errors);
  const consumptionUnit = unit(input, 'consumptionUnit', 'La unidad de consumo', errors);
  const wastePct = decimal(input.wastePct ?? '0', 'wastePct', 'La merma', errors, {
    min: 0,
    max: 100,
    maxExclusive: true,
  });

  if (purchaseUnit && consumptionUnit && !areCompatible(purchaseUnit, consumptionUnit)) {
    errors.consumptionUnit =
      'La unidad de consumo debe ser del mismo tipo que la de compra (peso con peso, volumen con volumen, unidades con unidades)';
  }

  let supplierId: string | null = null;
  if (input.supplierId !== undefined && input.supplierId !== null && input.supplierId !== '') {
    if (typeof input.supplierId !== 'string' || !/^[0-9a-f-]{36}$/.test(input.supplierId)) {
      errors.supplierId = 'El proveedor no es válido';
    } else supplierId = input.supplierId;
  }

  if (Object.keys(errors).length > 0 || !purchaseUnit || !consumptionUnit) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name,
      category,
      supplier: supplierText === '' ? null : supplierText,
      supplierId,
      purchasePrice,
      purchaseQuantity,
      purchaseUnit,
      consumptionUnit,
      wastePct,
    },
  };
}

/**
 * `ingredientUnits` (opcional) mapea id de ingrediente → su unidad de consumo.
 * Si se proporciona, se comprueba que existan y que la unidad de cada línea sea compatible.
 */
export function validateRecipeInput(
  input: unknown,
  ingredientUnits?: ReadonlyMap<string, UnitCode>,
): Validation<RecipeInput> {
  const errors: FieldErrors = {};
  if (!isRecord(input)) return { ok: false, errors: { _: 'Datos no válidos' } };

  const name = text(input, 'name', 'El nombre del plato', LIMITS.nameMax, errors, true);
  const description = text(input, 'description', 'La descripción', LIMITS.descriptionMax, errors, false);
  const category = text(input, 'category', 'La categoría', LIMITS.categoryMax, errors, true);

  const servingsRaw = input.servings;
  let servings = 0;
  if (typeof servingsRaw === 'number' ? Number.isInteger(servingsRaw) : typeof servingsRaw === 'string' && /^\d+$/.test(servingsRaw.trim())) {
    servings = Number(servingsRaw);
  }
  if (servings < 1 || servings > LIMITS.servingsMax) {
    errors.servings = `Las raciones deben ser un número entero entre 1 y ${LIMITS.servingsMax}`;
  }

  const vatRaw = Decimal.tryParse(typeof input.vatRatePct === 'string' || typeof input.vatRatePct === 'number' ? input.vatRatePct : '');
  const vatRatePct = vatRaw ? vatRaw.toString() : '';
  if (!vatRatePct || !(VAT_RATES as readonly string[]).includes(vatRatePct)) {
    errors.vatRatePct = `El IVA debe ser uno de: ${VAT_RATES.join(' %, ')} %`;
  }

  let sellingPriceGross: string | null = null;
  const priceRaw = input.sellingPriceGross;
  if (priceRaw !== undefined && priceRaw !== null && !(typeof priceRaw === 'string' && priceRaw.trim() === '')) {
    const p = decimal(priceRaw, 'sellingPriceGross', 'El precio de venta', errors, { min: 0, max: LIMITS.priceMax });
    sellingPriceGross = p === '' ? null : p;
  }

  const targetFoodCostPct = decimal(
    input.targetFoodCostPct ?? DEFAULT_TARGET_FOOD_COST,
    'targetFoodCostPct',
    'El Food Cost objetivo',
    errors,
    { min: 0, minExclusive: true, max: 100 },
  );

  const lines: RecipeLine[] = [];
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    errors.lines = 'Añade al menos un ingrediente a la receta';
  } else if (input.lines.length > LIMITS.linesMax) {
    errors.lines = `Una receta no puede tener más de ${LIMITS.linesMax} ingredientes`;
  } else {
    const seen = new Set<string>();
    input.lines.forEach((l: unknown, i: number) => {
      const key = `lines.${i}`;
      if (!isRecord(l) || typeof l.ingredientId !== 'string' || l.ingredientId === '') {
        errors[`${key}.ingredientId`] = 'Elige un ingrediente';
        return;
      }
      if (seen.has(l.ingredientId)) {
        errors[`${key}.ingredientId`] = 'Este ingrediente ya está en la receta; modifica su cantidad en lugar de repetirlo';
      }
      seen.add(l.ingredientId);
      const quantity = decimal(l.quantity, `${key}.quantity`, 'La cantidad', errors, {
        min: 0,
        minExclusive: true,
        max: LIMITS.quantityMax,
      });
      const lineUnit = unit(l, 'unit', 'La unidad', {}) ;
      if (!lineUnit) {
        errors[`${key}.unit`] = 'La unidad no es válida';
        return;
      }
      if (ingredientUnits) {
        const base = ingredientUnits.get(l.ingredientId);
        if (!base) errors[`${key}.ingredientId`] = 'El ingrediente no existe';
        else if (!areCompatible(lineUnit, base)) errors[`${key}.unit`] = 'La unidad no es compatible con la del ingrediente';
      }
      if (quantity !== '') lines.push({ ingredientId: l.ingredientId, quantity, unit: lineUnit });
    });
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { name, description, category, servings, vatRatePct, sellingPriceGross, targetFoodCostPct, lines },
  };
}
