import { Decimal } from './decimal.ts';

/**
 * Unidades soportadas y conversión entre unidades compatibles.
 *
 * Solo se convierte dentro de la misma dimensión (masa↔masa, volumen↔volumen, conteo↔conteo).
 * NO se convierte masa↔volumen: requeriría la densidad de cada producto, que no tenemos.
 */

export const UNIT_CODES = ['kg', 'g', 'l', 'ml', 'ud', 'docena'] as const;
export type UnitCode = (typeof UNIT_CODES)[number];

export type Dimension = 'mass' | 'volume' | 'count';

interface UnitDef {
  readonly label: string;
  readonly symbol: string;
  readonly dimension: Dimension;
  /** Cuántas unidades base (g, ml, ud) hay en 1 de esta unidad. */
  readonly toBase: Decimal;
}

export const UNITS: Readonly<Record<UnitCode, UnitDef>> = {
  kg: { label: 'Kilogramos', symbol: 'kg', dimension: 'mass', toBase: Decimal.fromInt(1000) },
  g: { label: 'Gramos', symbol: 'g', dimension: 'mass', toBase: Decimal.ONE },
  l: { label: 'Litros', symbol: 'l', dimension: 'volume', toBase: Decimal.fromInt(1000) },
  ml: { label: 'Mililitros', symbol: 'ml', dimension: 'volume', toBase: Decimal.ONE },
  ud: { label: 'Unidades', symbol: 'ud', dimension: 'count', toBase: Decimal.ONE },
  docena: { label: 'Docenas', symbol: 'doc', dimension: 'count', toBase: Decimal.fromInt(12) },
};

export class IncompatibleUnitsError extends Error {
  constructor(from: UnitCode, to: UnitCode) {
    super(`No se puede convertir de ${from} a ${to}: unidades incompatibles`);
    this.name = 'IncompatibleUnitsError';
  }
}

export function isUnitCode(value: unknown): value is UnitCode {
  return typeof value === 'string' && (UNIT_CODES as readonly string[]).includes(value);
}

export function areCompatible(a: UnitCode, b: UnitCode): boolean {
  return UNITS[a].dimension === UNITS[b].dimension;
}

/** Unidades en las que se puede expresar una cantidad medida en `unit` (incluida ella misma). */
export function compatibleUnits(unit: UnitCode): UnitCode[] {
  return UNIT_CODES.filter((u) => areCompatible(u, unit));
}

/** Convierte `quantity` de `from` a `to`. Lanza IncompatibleUnitsError si no son de la misma dimensión. */
export function convert(quantity: Decimal, from: UnitCode, to: UnitCode): Decimal {
  if (!areCompatible(from, to)) throw new IncompatibleUnitsError(from, to);
  if (from === to) return quantity;
  return quantity.mul(UNITS[from].toBase).div(UNITS[to].toBase);
}
