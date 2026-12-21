import { randomUUID } from 'node:crypto';
import type { Repository } from '../data/repository.ts';
import { Decimal } from '../shared/engine/decimal.ts';
import {
  breakdown, delta, entryAmounts, monthlyResults, monthOf, monthRange, previousMonth, type BreakdownRow, type MonthlyResult,
} from '../shared/engine/finance.ts';
import { purchaseLineAmounts, purchaseTotals } from '../shared/engine/purchasing.ts';
import type { FinanceEntry, FinanceEntryView, Purchase } from '../shared/types.ts';
import { validateFinanceEntryInput } from '../shared/validationFinance.ts';
import { isValidDate } from '../shared/validationPurchasing.ts';
import { fail, ok, type ServiceResult } from './result.ts';
import type { LocationsStore } from '../locations/store.ts';
import { matchesLocationFilter, resolveLocationId } from '../locations/resolve.ts';
import type { LocationRecord } from '../locations/store.ts';
import { currentTenantId } from '../tenancy/context.ts';
import { isRecord } from '../shared/validation.ts';

export interface FinanceDeps {
  repo: Repository;
  locations?: LocationsStore;
  now?: () => Date;
  newId?: () => string;
  timeZone?: string;
}

export interface FinanceFilter {
  locationId?: string;
  kind?: 'income' | 'expense';
  category?: string;
  from?: string;
  to?: string;
  q?: string;
}

export interface MonthRowView {
  month: string;
  income: string;
  rawMaterials: string;
  grossMargin: string;
  expenses: string;
  result: string;
  resultPct: string | null;
  foodCostPct: string | null;
  incomeCount: number;
  expenseCount: number;
}

export interface DeltaView {
  abs: string;
  pct: string | null;
}

export interface BreakdownView {
  category: string;
  amount: string;
  pct: string;
  count: number;
}

export interface FinanceSummaryView {
  /** Mes analizado (YYYY-MM). */
  month: string;
  previousMonth: string;
  /** Últimos meses, del más antiguo al seleccionado. */
  months: MonthRowView[];
  current: MonthRowView;
  previous: MonthRowView;
  /** Variación del mes frente al anterior. */
  changes: { income: DeltaView; rawMaterials: DeltaView; expenses: DeltaView; result: DeltaView };
  incomeByCategory: BreakdownView[];
  expensesByCategory: BreakdownView[];
  /** Compras recibidas del mes por proveedor (base imponible). */
  purchasesBySupplier: BreakdownView[];
  /** Solo se cuentan compras en estado "recibida". */
  receivedPurchasesCount: number;
  pendingPurchasesNet: string;
  /** Acumulado de los meses mostrados. */
  totals: MonthRowView;
}

const rowView = (r: MonthlyResult): MonthRowView => ({
  month: r.month,
  income: r.income.toString(),
  rawMaterials: r.rawMaterials.toString(),
  grossMargin: r.grossMargin.toString(),
  expenses: r.expenses.toString(),
  result: r.result.toString(),
  resultPct: r.resultPct?.toString() ?? null,
  foodCostPct: r.foodCostPct?.toString() ?? null,
  incomeCount: r.incomeCount,
  expenseCount: r.expenseCount,
});

const deltaView = (cur: Decimal, prev: Decimal): DeltaView => {
  const d = delta(cur, prev);
  return { abs: d.abs.toString(), pct: d.pct?.toString() ?? null };
};

const breakdownView = (rows: BreakdownRow[]): BreakdownView[] =>
  rows.map((r) => ({ category: r.category, amount: r.amount.toString(), pct: r.pct.toString(), count: r.count }));

function purchaseNet(p: Purchase): Decimal {
  return purchaseTotals(p.lines.map((l) => purchaseLineAmounts({
    quantity: Decimal.parse(l.quantity),
    unitPrice: Decimal.parse(l.unitPrice),
    discountPct: Decimal.parse(l.discountPct),
    vatPct: Decimal.parse(l.vatPct),
  }))).net;
}

function view(e: FinanceEntry): FinanceEntryView {
  const a = entryAmounts(Decimal.parse(e.net), Decimal.parse(e.vatPct));
  return { ...e, net: a.net.toString(), vat: a.vat.toString(), total: a.total.toString() };
}

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export class FinanceService {
  private readonly repo: Repository;
  private readonly locations: LocationsStore | undefined;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly timeZone: string;

  constructor(deps: FinanceDeps) {
    this.repo = deps.repo;
    // Como PurchasingService: el repositorio real también es LocationsStore.
    this.locations = deps.locations
      ?? (typeof (deps.repo as Partial<LocationsStore>).listLocations === 'function'
        ? deps.repo as unknown as LocationsStore
        : undefined);
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
    this.timeZone = deps.timeZone ?? 'Europe/Madrid';
  }

  /** Mes actual (YYYY-MM) en la zona horaria del negocio. */
  currentMonth(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: this.timeZone, year: 'numeric', month: '2-digit' }).format(this.now()).slice(0, 7);
  }

  /** Locales para el filtro: un apunte sin local cuenta en el principal. */
  private async filterLocations(locationId?: string): Promise<LocationRecord[]> {
    if (!locationId || !this.locations) return [];
    return this.locations.listLocations();
  }

  async listEntries(filter: FinanceFilter = {}): Promise<ServiceResult<{ entries: FinanceEntryView[]; totals: { count: number; income: string; expenses: string; balance: string } }>> {
    if ((filter.from && !isValidDate(filter.from)) || (filter.to && !isValidDate(filter.to))) return fail(400, 'Las fechas del filtro no son válidas');
    if (filter.kind && filter.kind !== 'income' && filter.kind !== 'expense') return fail(400, 'El tipo no es válido');
    const q = filter.q?.trim().toLowerCase();
    const locs = await this.filterLocations(filter.locationId);
    const entries = (await this.repo.listFinanceEntries())
      .filter((e) => !filter.locationId || (locs.length
        ? matchesLocationFilter(e.locationId, filter.locationId, locs)
        : e.locationId === filter.locationId))
      .filter((e) => !filter.kind || e.kind === filter.kind)
      .filter((e) => !filter.category || e.category === filter.category)
      .filter((e) => !filter.from || e.date >= filter.from)
      .filter((e) => !filter.to || e.date <= filter.to)
      .filter((e) => !q || e.description.toLowerCase().includes(q) || e.category.toLowerCase().includes(q) || e.notes.toLowerCase().includes(q))
      .map(view);
    const sum = (kind: 'income' | 'expense') => Decimal.sum(entries.filter((e) => e.kind === kind).map((e) => Decimal.parse(e.net)));
    const income = sum('income');
    const expenses = sum('expense');
    return ok({ entries, totals: { count: entries.length, income: income.toString(), expenses: expenses.toString(), balance: income.sub(expenses).toString() } });
  }

  async createEntry(raw: unknown): Promise<ServiceResult<FinanceEntryView>> {
    const v = validateFinanceEntryInput(raw);
    if (!v.ok) return fail(400, 'Revisa los campos marcados', { errors: v.errors });
    const loc = await resolveLocationId(this.locations, currentTenantId(), isRecord(raw) ? raw.locationId : undefined);
    if (!loc.ok) return loc;
    const stamp = this.now().toISOString();
    const entry: FinanceEntry = { ...v.value, locationId: loc.value, id: this.newId(), createdAt: stamp, updatedAt: stamp };
    await this.repo.createFinanceEntry(entry);
    return ok(view(entry));
  }

  async updateEntry(id: string, raw: unknown): Promise<ServiceResult<FinanceEntryView>> {
    const existing = await this.repo.getFinanceEntry(id);
    if (!existing) return fail(404, 'El apunte no existe');
    const v = validateFinanceEntryInput(raw);
    if (!v.ok) return fail(400, 'Revisa los campos marcados', { errors: v.errors });
    const loc = await resolveLocationId(this.locations, currentTenantId(),
      isRecord(raw) && 'locationId' in raw ? raw.locationId : undefined, existing.locationId ?? null);
    if (!loc.ok) return loc;
    const entry: FinanceEntry = { ...v.value, locationId: loc.value, id, createdAt: existing.createdAt, updatedAt: this.now().toISOString() };
    await this.repo.updateFinanceEntry(entry);
    return ok(view(entry));
  }

  async deleteEntry(id: string): Promise<ServiceResult<null>> {
    if (!(await this.repo.deleteFinanceEntry(id))) return fail(404, 'El apunte no existe');
    return ok(null);
  }

  /** Resumen del mes `month` (por defecto el actual) con los `monthsBack` últimos meses (3–24, por defecto 6). */
  async summary(opts: { month?: string; months?: number; locationId?: string } = {}): Promise<ServiceResult<FinanceSummaryView>> {
    const month = opts.month ?? this.currentMonth();
    if (!MONTH_PATTERN.test(month)) return fail(400, 'El mes no es válido (usa AAAA-MM)');
    const count = opts.months ?? 6;
    if (!Number.isInteger(count) || count < 2 || count > 24) return fail(400, 'El número de meses debe estar entre 2 y 24');

    const [allEntries, allPurchases, suppliers, locs] = await Promise.all([
      this.repo.listFinanceEntries(), this.repo.listPurchases(), this.repo.listSuppliers(),
      this.filterLocations(opts.locationId),
    ]);
    const inLoc = (id: string | null | undefined) => !opts.locationId
      || (locs.length ? matchesLocationFilter(id, opts.locationId, locs) : id === opts.locationId);
    const entries = allEntries.filter((e) => inLoc(e.locationId));
    const purchases = allPurchases.filter((p) => inLoc(p.locationId));
    const received = purchases.filter((p) => p.status === 'received').map((p) => ({ p, date: p.date, net: purchaseNet(p) }));
    const amountEntries = entries.map((e) => ({ kind: e.kind, date: e.date, net: Decimal.parse(e.net).round(2) }));
    const months = monthRange(month, count);
    const rows = monthlyResults(amountEntries, received, months);
    const current = rows[rows.length - 1] as MonthlyResult;
    const prevKey = previousMonth(month);
    const previous = (rows.length >= 2 ? rows[rows.length - 2] : monthlyResults(amountEntries, received, [prevKey])[0]) as MonthlyResult;

    const inMonth = (kind: 'income' | 'expense') =>
      entries.filter((e) => e.kind === kind && monthOf(e.date) === month).map((e) => ({ category: e.category, net: Decimal.parse(e.net).round(2) }));
    const names = new Map(suppliers.map((s) => [s.id, s.name]));
    const monthPurchases = received.filter((r) => monthOf(r.date) === month);
    const pendingNet = Decimal.sum(purchases.filter((p) => p.status === 'pending' && monthOf(p.date) === month).map(purchaseNet));

    // Acumulado: suma de las filas mensuales ya calculadas.
    const sumRows = (f: (r: MonthlyResult) => Decimal) => Decimal.sum(rows.map(f));
    const totalIncome = sumRows((r) => r.income);
    const totalRaw = sumRows((r) => r.rawMaterials);
    const totalExpenses = sumRows((r) => r.expenses);
    const totalResult = totalIncome.sub(totalRaw).sub(totalExpenses);
    const totalRow: MonthRowView = {
      month: 'total',
      income: totalIncome.toString(),
      rawMaterials: totalRaw.toString(),
      grossMargin: totalIncome.sub(totalRaw).toString(),
      expenses: totalExpenses.toString(),
      result: totalResult.toString(),
      resultPct: totalIncome.gt(0) ? totalResult.div(totalIncome).mul(100).toString() : null,
      foodCostPct: totalIncome.gt(0) ? totalRaw.div(totalIncome).mul(100).toString() : null,
      incomeCount: rows.reduce((n, r) => n + r.incomeCount, 0),
      expenseCount: rows.reduce((n, r) => n + r.expenseCount, 0),
    };

    return ok({
      month,
      previousMonth: prevKey,
      months: rows.map(rowView),
      current: rowView(current),
      previous: rowView(previous),
      changes: {
        income: deltaView(current.income, previous.income),
        rawMaterials: deltaView(current.rawMaterials, previous.rawMaterials),
        expenses: deltaView(current.expenses, previous.expenses),
        result: deltaView(current.result, previous.result),
      },
      incomeByCategory: breakdownView(breakdown(inMonth('income'))),
      expensesByCategory: breakdownView(breakdown(inMonth('expense'))),
      purchasesBySupplier: breakdownView(breakdown(monthPurchases.map((r) => ({ category: names.get(r.p.supplierId) ?? '—', net: r.net })))),
      receivedPurchasesCount: monthPurchases.length,
      pendingPurchasesNet: pendingNet.toString(),
      totals: totalRow,
    });
  }
}
