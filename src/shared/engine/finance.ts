import { Decimal } from './decimal.ts';

/**
 * Motor de finanzas. Funciones puras, sin UI ni base de datos.
 *
 * Reglas:
 *  - Todos los importes de análisis van SIN IVA (base imponible): el IVA no es ingreso ni gasto del negocio.
 *  - La materia prima NO se registra a mano: sale de las compras RECIBIDAS (las pendientes y anuladas no cuentan),
 *    por fecha de compra. Así no se duplica nada entre Compras y Finanzas.
 *  - "Compras de materia prima" es una aproximación del coste de ventas: no corrige la variación de existencias.
 */

export const INCOME_CATEGORIES = ['Ventas en sala', 'Venta para llevar', 'Delivery', 'Eventos y catering', 'Otros ingresos'] as const;
export const EXPENSE_CATEGORIES = [
  'Personal',
  'Alquiler',
  'Suministros',
  'Marketing',
  'Mantenimiento',
  'Seguros y gestoría',
  'Impuestos y tasas',
  'Otros gastos',
] as const;
export const PAYMENT_METHODS = ['cash', 'card', 'transfer', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  cash: 'Efectivo',
  card: 'Tarjeta',
  transfer: 'Transferencia',
  other: 'Otro',
};

export type EntryKind = 'income' | 'expense';

export function categoriesFor(kind: EntryKind): readonly string[] {
  return kind === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
}

export interface EntryAmounts {
  net: Decimal;
  vat: Decimal;
  total: Decimal;
}

/** Base, IVA y total de un apunte (IVA redondeado a céntimos). */
export function entryAmounts(net: Decimal, vatPct: Decimal): EntryAmounts {
  const base = net.round(2);
  const vat = base.mul(vatPct.div(100)).round(2);
  return { net: base, vat, total: base.add(vat) };
}

/** 'YYYY-MM' de una fecha 'YYYY-MM-DD'. */
export function monthOf(ymd: string): string {
  return ymd.slice(0, 7);
}

/** Meses consecutivos (YYYY-MM) terminando en `endMonth`, del más antiguo al más reciente. */
export function monthRange(endMonth: string, count: number): string[] {
  const [y, m] = endMonth.split('-').map(Number) as [number, number];
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const total = y * 12 + (m - 1) - i;
    out.push(`${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`);
  }
  return out;
}

export function previousMonth(month: string): string {
  return monthRange(month, 2)[0] as string;
}

export interface MonthlyResult {
  month: string;
  income: Decimal;
  rawMaterials: Decimal;
  /** Ingresos − materia prima. */
  grossMargin: Decimal;
  expenses: Decimal;
  /** Ingresos − materia prima − gastos. */
  result: Decimal;
  /** Resultado ÷ ingresos × 100; null si no hay ingresos. */
  resultPct: Decimal | null;
  /** Materia prima ÷ ingresos × 100; null si no hay ingresos. */
  foodCostPct: Decimal | null;
  incomeCount: number;
  expenseCount: number;
}

export interface AmountEntry {
  kind: EntryKind;
  date: string;
  net: Decimal;
}

export interface PurchaseAmount {
  date: string;
  net: Decimal;
}

/** Resultado de cada mes pedido (los meses sin datos salen a cero). */
export function monthlyResults(entries: readonly AmountEntry[], receivedPurchases: readonly PurchaseAmount[], months: readonly string[]): MonthlyResult[] {
  return months.map((month) => {
    const inMonth = entries.filter((e) => monthOf(e.date) === month);
    const incomes = inMonth.filter((e) => e.kind === 'income');
    const expenses = inMonth.filter((e) => e.kind === 'expense');
    const income = Decimal.sum(incomes.map((e) => e.net));
    const expense = Decimal.sum(expenses.map((e) => e.net));
    const raw = Decimal.sum(receivedPurchases.filter((p) => monthOf(p.date) === month).map((p) => p.net));
    const grossMargin = income.sub(raw);
    const result = grossMargin.sub(expense);
    const hasIncome = income.gt(0);
    return {
      month,
      income,
      rawMaterials: raw,
      grossMargin,
      expenses: expense,
      result,
      resultPct: hasIncome ? result.div(income).mul(100) : null,
      foodCostPct: hasIncome ? raw.div(income).mul(100) : null,
      incomeCount: incomes.length,
      expenseCount: expenses.length,
    };
  });
}

export interface BreakdownRow {
  category: string;
  amount: Decimal;
  /** Parte del total (0–100). */
  pct: Decimal;
  count: number;
}

/** Reparto por categoría, de mayor a menor importe. */
export function breakdown(items: readonly { category: string; net: Decimal }[]): BreakdownRow[] {
  const total = Decimal.sum(items.map((i) => i.net));
  const map = new Map<string, { amount: Decimal; count: number }>();
  for (const i of items) {
    const cur = map.get(i.category) ?? { amount: Decimal.ZERO, count: 0 };
    map.set(i.category, { amount: cur.amount.add(i.net), count: cur.count + 1 });
  }
  return [...map.entries()]
    .map(([category, v]) => ({ category, amount: v.amount, count: v.count, pct: total.gt(0) ? v.amount.div(total).mul(100) : Decimal.ZERO }))
    .sort((a, b) => b.amount.cmp(a.amount) || a.category.localeCompare(b.category, 'es'));
}

export interface Delta {
  /** actual − anterior */
  abs: Decimal;
  /** Variación porcentual sobre |anterior|; null si el anterior es 0. */
  pct: Decimal | null;
}

export function delta(current: Decimal, previous: Decimal): Delta {
  const abs = current.sub(previous);
  return { abs, pct: previous.isZero() ? null : abs.div(previous.abs()).mul(100) };
}
