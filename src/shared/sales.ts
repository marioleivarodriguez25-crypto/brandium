import { Decimal } from './engine/decimal.ts';

/**
 * Brandium Sales: tipos y cálculos compartidos (servidor + navegador vía web/shared).
 *
 * Reglas de cálculo (Decimal exacto, nunca float):
 *  - Cada registro es una venta (signo +) o una devolución (signo −). La cantidad
 *    guardada es siempre > 0; el signo lo aporta `kind`.
 *  - Bruto tras descuento = signo × unidades × precio bruto unitario × (1 − descuento/100).
 *  - Base imponible = bruto / (1 + IVA/100); cuota de IVA = bruto − base.
 *  - Coste estimado = signo × unidades × coste por ración CONGELADO (snapshot) al
 *    registrar/importar/vincular. Cambios posteriores de ingredientes o de la receta
 *    NO alteran registros pasados: el snapshot es el coste histórico de esa venta.
 *  - Margen bruto estimado = base imponible − coste estimado. Es margen BRUTO
 *    (solo descuenta materia prima estimada), nunca beneficio neto: no incluye
 *    personal, alquiler ni ningún otro gasto.
 *  - Sin receta vinculada (o sin snapshot) no hay coste ni margen: null, jamás 0
 *    inventado. Esos registros sí cuentan en facturación.
 */

export const SALE_SOURCES = ['manual', 'csv', 'xlsx'] as const;
export type SaleSource = (typeof SALE_SOURCES)[number];

export const SALE_KINDS = ['sale', 'return'] as const;
export type SaleKind = (typeof SALE_KINDS)[number];

export const SALE_KIND_LABELS: Record<SaleKind, string> = {
  sale: 'Venta',
  return: 'Devolución',
};

/** Campos de un registro de venta que intervienen en los importes (decimales como texto). */
export interface SaleAmountInput {
  kind: SaleKind;
  quantity: string;
  unitPriceGross: string;
  vatRatePct: string;
  discountPct: string;
  costPerServingSnapshot: string | null;
}

/** Importes derivados de un registro, con signo (devoluciones en negativo). */
export interface SaleAmounts {
  /** Unidades con signo: + venta, − devolución. */
  signedQuantity: string;
  /** Facturación bruta tras descuento, IVA incluido, con signo. */
  gross: string;
  /** Base imponible (sin IVA), con signo. */
  netBase: string;
  /** Cuota de IVA (bruto − base), con signo. */
  vatAmount: string;
  /** Coste estimado de materia prima con signo; null sin snapshot. */
  estimatedCost: string | null;
  /** Margen bruto estimado (base − coste); null sin coste. Nunca beneficio neto. */
  grossMargin: string | null;
  /** Margen bruto / base × 100; null sin coste o con base 0. */
  grossMarginPct: string | null;
}

export function computeSaleAmounts(input: SaleAmountInput): SaleAmounts {
  const sign = input.kind === 'return' ? Decimal.parse('-1') : Decimal.ONE;
  const quantity = Decimal.parse(input.quantity);
  const signedQuantity = sign.mul(quantity);
  const discountFactor = Decimal.ONE.sub(Decimal.parse(input.discountPct).div(100));
  const gross = signedQuantity.mul(Decimal.parse(input.unitPriceGross)).mul(discountFactor);
  const netBase = gross.div(Decimal.ONE.add(Decimal.parse(input.vatRatePct).div(100)));
  const vatAmount = gross.sub(netBase);
  const estimatedCost = input.costPerServingSnapshot === null
    ? null
    : signedQuantity.mul(Decimal.parse(input.costPerServingSnapshot));
  const grossMargin = estimatedCost === null ? null : netBase.sub(estimatedCost);
  const grossMarginPct = grossMargin === null || netBase.isZero()
    ? null
    : grossMargin.div(netBase).mul(100);
  return {
    signedQuantity: signedQuantity.toString(),
    gross: gross.toString(),
    netBase: netBase.toString(),
    vatAmount: vatAmount.toString(),
    estimatedCost: estimatedCost?.toString() ?? null,
    grossMargin: grossMargin?.toString() ?? null,
    grossMarginPct: grossMarginPct?.toString() ?? null,
  };
}

/**
 * Nombre normalizado para emparejar productos del TPV con recetas y mappings:
 * minúsculas, sin acentos, cualquier separador convertido en un espacio.
 * «Salmón  a la PLANCHA» y «salmon a la plancha» coinciden.
 */
export function normalizeProductName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Columnas de la plantilla de importación (CSV y XLSX comparten cabecera). */
export const SALES_IMPORT_COLUMNS = [
  'fecha', 'producto', 'unidades', 'precio', 'iva', 'descuento_pct', 'tipo', 'id_externo', 'receta',
] as const;
