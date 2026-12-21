import { Decimal } from "./decimal.js";
/**
 * Motor de finanzas. Funciones puras, sin UI ni base de datos.
 *
 * Reglas:
 *  - Todos los importes de análisis van SIN IVA (base imponible): el IVA no es ingreso ni gasto del negocio.
 *  - La materia prima NO se registra a mano: sale de las compras RECIBIDAS (las pendientes y anuladas no cuentan),
 *    por fecha de compra. Así no se duplica nada entre Compras y Finanzas.
 *  - "Compras de materia prima" es una aproximación del coste de ventas: no corrige la variación de existencias.
 */
export const INCOME_CATEGORIES = ['Ventas en sala', 'Venta para llevar', 'Delivery', 'Eventos y catering', 'Otros ingresos'];
export const EXPENSE_CATEGORIES = [
    'Personal',
    'Alquiler',
    'Suministros',
    'Marketing',
    'Mantenimiento',
    'Seguros y gestoría',
    'Impuestos y tasas',
    'Otros gastos',
];
export const PAYMENT_METHODS = ['cash', 'card', 'transfer', 'other'];
export const PAYMENT_METHOD_LABELS = {
    cash: 'Efectivo',
    card: 'Tarjeta',
    transfer: 'Transferencia',
    other: 'Otro',
};
export function categoriesFor(kind) {
    return kind === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
}
/** Base, IVA y total de un apunte (IVA redondeado a céntimos). */
export function entryAmounts(net, vatPct) {
    const base = net.round(2);
    const vat = base.mul(vatPct.div(100)).round(2);
    return { net: base, vat, total: base.add(vat) };
}
/** 'YYYY-MM' de una fecha 'YYYY-MM-DD'. */
export function monthOf(ymd) {
    return ymd.slice(0, 7);
}
/** Meses consecutivos (YYYY-MM) terminando en `endMonth`, del más antiguo al más reciente. */
export function monthRange(endMonth, count) {
    const [y, m] = endMonth.split('-').map(Number);
    const out = [];
    for (let i = count - 1; i >= 0; i--) {
        const total = y * 12 + (m - 1) - i;
        out.push(`${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`);
    }
    return out;
}
export function previousMonth(month) {
    return monthRange(month, 2)[0];
}
/** Resultado de cada mes pedido (los meses sin datos salen a cero). */
export function monthlyResults(entries, receivedPurchases, months) {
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
/** Reparto por categoría, de mayor a menor importe. */
export function breakdown(items) {
    const total = Decimal.sum(items.map((i) => i.net));
    const map = new Map();
    for (const i of items) {
        const cur = map.get(i.category) ?? { amount: Decimal.ZERO, count: 0 };
        map.set(i.category, { amount: cur.amount.add(i.net), count: cur.count + 1 });
    }
    return [...map.entries()]
        .map(([category, v]) => ({ category, amount: v.amount, count: v.count, pct: total.gt(0) ? v.amount.div(total).mul(100) : Decimal.ZERO }))
        .sort((a, b) => b.amount.cmp(a.amount) || a.category.localeCompare(b.category, 'es'));
}
export function delta(current, previous) {
    const abs = current.sub(previous);
    return { abs, pct: previous.isZero() ? null : abs.div(previous.abs()).mul(100) };
}
