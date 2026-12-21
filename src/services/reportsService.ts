import { Decimal } from '../shared/engine/decimal.ts';
import { PAYMENT_METHOD_LABELS } from '../shared/engine/finance.ts';
import { isValidDate } from '../shared/validationPurchasing.ts';
import type { FinanceService } from './financeService.ts';
import type { KitchenService } from './kitchenService.ts';
import type { PurchasingService } from './purchasingService.ts';
import type { LocationRecord, LocationsStore } from '../locations/store.ts';
import { resolveLocationFilter, type LocationFilter } from '../locations/resolve.ts';
import { fail, ok, type ServiceResult } from './result.ts';

/**
 * Informes de solo lectura. Cada informe es una tabla genérica (columnas tipadas + filas) para que la
 * pantalla, la impresión y la exportación CSV/PDF usen exactamente los mismos datos.
 *
 * Filtro por local (multilocal): `locationId` concreto o todos los locales.
 * - Inventario: existencias, mínimo, estado y valor de ese local (stock por
 *   local); el coste unitario es el último precio de compra, compartido.
 * - Compras, ingresos/gastos y resultado: solo lo registrado en ese local
 *   (un registro sin local cuenta en el principal). Los costes comunes NO
 *   se reparten entre locales: cuentan donde se registraron.
 * - Costes de platos: recetas, ingredientes y proveedores son compartidos,
 *   así que no hay coste por local que inventar: las cifras son las mismas
 *   para cualquier local y el informe lo dice en subtítulo y notas.
 * Un local desconocido o de otra empresa es error 400, nunca un informe
 * vacío silencioso. Un local desactivado sí se puede consultar (histórico).
 */

export type ColumnType = 'text' | 'money' | 'pct' | 'qty' | 'date' | 'int';
export interface ReportColumn {
  key: string;
  label: string;
  type: ColumnType;
}
export type ReportRow = Record<string, string | null>;

export interface Report {
  /** Id del informe (los de Sales usan `sales-<tipo>` y comparten el formato CSV). */
  id: string;
  title: string;
  subtitle: string;
  generatedAt: string;
  columns: ReportColumn[];
  rows: ReportRow[];
  /** Fila de totales (mismas claves que las columnas) o null. */
  totals: ReportRow | null;
  /** Aclaraciones sobre cómo se calcula, para no malinterpretar las cifras. */
  notes: string[];
  /** Local del informe; null/ausente = todos los locales. */
  locationId?: string | null;
  locationName?: string | null;
  /** Periodo cubierto (AAAA-MM-DD o AAAA-MM), para el nombre de fichero. */
  periodFrom?: string | null;
  periodTo?: string | null;
}

export const REPORT_IDS = ['costs', 'inventory', 'purchases', 'movements', 'result'] as const;
export type ReportId = (typeof REPORT_IDS)[number];

export const REPORT_CATALOG: { id: ReportId; title: string; description: string; params: ('range' | 'month' | 'location')[] }[] = [
  { id: 'costs', title: 'Costes y rentabilidad de platos', description: 'Coste por ración, food cost y margen de cada plato frente a su objetivo.', params: ['location'] },
  { id: 'inventory', title: 'Inventario valorado', description: 'Existencias, stock mínimo, estado y valor estimado de cada ingrediente.', params: ['location'] },
  { id: 'purchases', title: 'Compras', description: 'Compras de un periodo con proveedor, documento, estado e importes.', params: ['range', 'location'] },
  { id: 'movements', title: 'Ingresos y gastos', description: 'Detalle de movimientos de Finanzas de un periodo, para tu gestoría.', params: ['range', 'location'] },
  { id: 'result', title: 'Resultado mensual', description: 'Ingresos, materia prima, gastos y resultado de los últimos meses.', params: ['month', 'location'] },
];

export interface ReportParams {
  from?: string;
  to?: string;
  month?: string;
  months?: number;
  /** Local concreto; sin él (o null/'') = todos los locales. */
  locationId?: string | null;
}

export interface ReportsDeps {
  kitchen: KitchenService;
  purchasing: PurchasingService;
  finance: FinanceService;
  /** Para validar el local y poner su nombre; sin él el filtro va por id. */
  locations?: LocationsStore;
  now?: () => Date;
}

/** Nombre de fichero de descarga: informe, local (si hay filtro) y periodo. */
export function reportFilename(report: Report, format: 'csv' | 'pdf'): string {
  const slug = (report.locationName ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const period = report.periodFrom && report.periodTo
    ? `${report.periodFrom}_${report.periodTo}`
    : report.generatedAt.slice(0, 10);
  return `brandium-${report.id}${slug ? `-${slug}` : ''}-${period}.${format}`;
}

const STOCK_LABEL = { ok: 'Correcto', low: 'Stock bajo', out: 'Sin existencias' } as const;
const PURCHASE_LABEL = { pending: 'Pendiente', received: 'Recibida', voided: 'Anulada' } as const;

function monthBounds(month: string): { from: string; to: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

export class ReportsService {
  private readonly deps: ReportsDeps;
  private readonly now: () => Date;

  constructor(deps: ReportsDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
  }

  catalog() {
    return REPORT_CATALOG;
  }

  private range(p: ReportParams): ServiceResult<{ from: string; to: string }> {
    const def = monthBounds(this.deps.finance.currentMonth());
    const from = p.from ?? def.from;
    const to = p.to ?? def.to;
    if (!isValidDate(from) || !isValidDate(to)) return fail(400, 'Las fechas del periodo no son válidas');
    if (from > to) return fail(400, 'La fecha inicial no puede ser posterior a la final');
    return ok({ from, to });
  }

  async build(id: string, params: ReportParams = {}): Promise<ServiceResult<Report>> {
    if (!REPORT_IDS.includes(id as ReportId)) return fail(404, 'El informe no existe');
    const scope = await resolveLocationFilter(this.deps.locations, params.locationId);
    if (!scope.ok) return scope;
    const locations = this.deps.locations ? await this.deps.locations.listLocations() : [];
    const generatedAt = this.now().toISOString();
    switch (id) {
      case 'costs': return ok(await this.costs(generatedAt, scope.value, locations));
      case 'inventory': return ok(await this.inventory(generatedAt, scope.value));
      case 'purchases': {
        const r = this.range(params);
        return r.ok ? this.purchases(generatedAt, r.value.from, r.value.to, scope.value, locations) : r;
      }
      case 'movements': {
        const r = this.range(params);
        return r.ok ? this.movements(generatedAt, r.value.from, r.value.to, scope.value, locations) : r;
      }
      case 'result': return this.result(generatedAt, params, scope.value, locations);
      default: return fail(404, 'El informe no existe');
    }
  }

  /** « · <local>» o « · Todos los locales» (solo si hay varios); '' si no aplica. */
  private scopeSuffix(scope: LocationFilter | null, locations: LocationRecord[]): string {
    if (scope) return ` · ${scope.name ?? 'Local elegido'}${scope.active ? '' : ' (desactivado)'}`;
    return locations.length > 1 ? ' · Todos los locales' : '';
  }

  private scopeFields(scope: LocationFilter | null) {
    return { locationId: scope?.id ?? null, locationName: scope?.name ?? null };
  }

  /** Nombre del local de un registro (sin local/desconocido = principal). */
  private locationNameOf(id: string | null | undefined, locations: LocationRecord[]): string | null {
    const found = locations.find((l) => l.id === id) ?? locations.find((l) => l.isPrimary);
    return found?.name ?? null;
  }

  private async costs(generatedAt: string, scope: LocationFilter | null, locations: LocationRecord[]): Promise<Report> {
    const recipes = await this.deps.kitchen.listRecipes();
    const rows: ReportRow[] = recipes
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name, 'es'))
      .map((r) => ({
        name: r.name,
        category: r.category,
        servings: String(r.servings),
        costPerServing: r.costPerServing,
        sellingPriceGross: r.sellingPriceGross,
        foodCostPct: r.current?.foodCostPct ?? null,
        targetFoodCostPct: r.targetFoodCostPct,
        margin: r.current?.grossMarginPerServing ?? null,
        marginPct: r.current?.grossMarginPct ?? null,
        status: r.aboveTarget === null ? 'Sin precio de venta' : r.aboveTarget ? 'Por encima del objetivo' : 'Dentro del objetivo',
      }));
    return {
      id: 'costs',
      title: 'Costes y rentabilidad de platos',
      subtitle: `Con los precios de compra actuales de tus ingredientes${this.scopeSuffix(scope, locations)}`,
      ...this.scopeFields(scope),
      generatedAt,
      columns: [
        { key: 'name', label: 'Plato', type: 'text' },
        { key: 'category', label: 'Categoría', type: 'text' },
        { key: 'servings', label: 'Raciones', type: 'int' },
        { key: 'costPerServing', label: 'Coste por ración', type: 'money' },
        { key: 'sellingPriceGross', label: 'PVP (con IVA)', type: 'money' },
        { key: 'foodCostPct', label: 'Food cost', type: 'pct' },
        { key: 'targetFoodCostPct', label: 'Objetivo', type: 'pct' },
        { key: 'margin', label: 'Margen por ración', type: 'money' },
        { key: 'marginPct', label: 'Margen', type: 'pct' },
        { key: 'status', label: 'Estado', type: 'text' },
      ],
      rows,
      totals: null,
      notes: [
        'El coste usa el último precio de compra de cada ingrediente y su merma; las compras recibidas lo actualizan.',
        'El food cost y el margen se calculan sobre el precio sin IVA. Un plato sin precio de venta no tiene food cost.',
        ...(scope || locations.length > 1
          ? ['Recetas, ingredientes y proveedores son compartidos entre locales: no se reparte ningún coste por local y estas cifras son las mismas para cualquier local.']
          : []),
      ],
    };
  }

  private async inventory(generatedAt: string, scope: LocationFilter | null): Promise<Report> {
    const inv = await this.deps.purchasing.inventory(scope?.id);
    const multi = !scope && inv.locations.length > 1;
    const rows: ReportRow[] = inv.rows
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name, 'es'))
      .map((r) => ({
        name: r.name, category: r.category, supplier: r.supplier, stock: r.stock, unit: r.unit, minStock: r.minStock,
        ...(multi ? {
          byLocation: r.locations.map((l) => `${l.locationName}: ${l.stock} ${r.unit}`).join(' · '),
        } : {}),
        status: STOCK_LABEL[r.status], costPerUnit: r.costPerUnit, value: r.value,
      }));
    return {
      id: 'inventory',
      title: 'Inventario valorado',
      subtitle: `Existencias actuales${scope ? ` · ${scope.name ?? inv.locationName ?? 'Local elegido'}${scope.active ? '' : ' (desactivado)'}` : multi ? ' · Todos los locales' : ''}`,
      ...this.scopeFields(scope ? { ...scope, name: scope.name ?? inv.locationName } : null),
      generatedAt,
      columns: [
        { key: 'name', label: 'Ingrediente', type: 'text' },
        { key: 'category', label: 'Categoría', type: 'text' },
        { key: 'supplier', label: 'Proveedor habitual', type: 'text' },
        { key: 'stock', label: 'Existencias', type: 'qty' },
        { key: 'unit', label: 'Unidad', type: 'text' },
        { key: 'minStock', label: 'Stock mínimo', type: 'qty' },
        ...(multi ? [{ key: 'byLocation', label: 'Existencias por local', type: 'text' as const }] : []),
        { key: 'status', label: 'Estado', type: 'text' },
        { key: 'costPerUnit', label: 'Coste por unidad', type: 'money' },
        { key: 'value', label: 'Valor estimado', type: 'money' },
      ],
      rows,
      totals: { name: 'Total', value: inv.summary.totalValue },
      notes: [
        'Valorado al último precio de compra (sin IVA). Las existencias negativas autorizadas valen 0 en su local.',
        ...(multi ? ['Existencias y mínimo son el total de todos los locales; el mínimo que alerta es el de cada local.'] : []),
        ...(scope ? ['Existencias, mínimo, estado y valor son solo de este local. El coste por unidad es el último precio de compra, compartido entre locales; los ingredientes y proveedores también son compartidos.'] : []),
        ...(inv.summary.hasStockData ? [] : ['Ningún ingrediente tiene movimientos todavía: el valor 0 significa "sin datos", no "valor cero".']),
      ],
    };
  }

  private async purchases(generatedAt: string, from: string, to: string, scope: LocationFilter | null, locations: LocationRecord[]): Promise<ServiceResult<Report>> {
    const list = await this.deps.purchasing.listPurchases({ from, to, ...(scope ? { locationId: scope.id } : {}) });
    const showLocal = !!scope || locations.length > 1;
    if (!list.ok) return list;
    const ps = list.value.purchases.slice().sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt));
    const rows: ReportRow[] = ps.map((p) => ({
      date: p.date, supplier: p.supplierName, document: p.documentNumber, status: PURCHASE_LABEL[p.status],
      ...(showLocal ? { location: this.locationNameOf(p.locationId, locations) ?? scope?.name ?? null } : {}),
      net: p.totals.net, vat: p.totals.vat, total: p.totals.total,
    }));
    const received = ps.filter((p) => p.status === 'received');
    const sum = (k: 'net' | 'vat' | 'total') => Decimal.sum(received.map((p) => Decimal.parse(p.totals[k]))).toString();
    return ok({
      id: 'purchases',
      title: 'Compras',
      subtitle: `Del ${from} al ${to}${this.scopeSuffix(scope, locations)}`,
      ...this.scopeFields(scope), periodFrom: from, periodTo: to,
      generatedAt,
      columns: [
        { key: 'date', label: 'Fecha', type: 'date' },
        { key: 'supplier', label: 'Proveedor', type: 'text' },
        { key: 'document', label: 'Documento', type: 'text' },
        { key: 'status', label: 'Estado', type: 'text' },
        ...(showLocal ? [{ key: 'location', label: 'Local', type: 'text' as const }] : []),
        { key: 'net', label: 'Base imponible', type: 'money' },
        { key: 'vat', label: 'IVA', type: 'money' },
        { key: 'total', label: 'Total', type: 'money' },
      ],
      rows,
      totals: { date: 'Total recibidas', net: sum('net'), vat: sum('vat'), total: sum('total') },
      notes: [
        'El total solo suma las compras recibidas; las pendientes y las anuladas aparecen en la lista pero no suman.',
        ...(scope ? [`Solo compras registradas en ${scope.name ?? 'el local elegido'} (una compra sin local cuenta en el principal). Los proveedores son compartidos y ninguna compra común se reparte entre locales.`] : []),
      ],
    });
  }

  private async movements(generatedAt: string, from: string, to: string, scope: LocationFilter | null, locations: LocationRecord[]): Promise<ServiceResult<Report>> {
    const list = await this.deps.finance.listEntries({ from, to, ...(scope ? { locationId: scope.id } : {}) });
    const showLocal = !!scope || locations.length > 1;
    if (!list.ok) return list;
    const entries = list.value.entries.slice().sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt));
    const rows: ReportRow[] = entries.map((e) => ({
      date: e.date, kind: e.kind === 'income' ? 'Ingreso' : 'Gasto', category: e.category, description: e.description || null,
      ...(showLocal ? { location: this.locationNameOf(e.locationId, locations) ?? scope?.name ?? null } : {}),
      payment: e.paymentMethod ? PAYMENT_METHOD_LABELS[e.paymentMethod] : null, net: e.net, vat: e.vat, total: e.total,
    }));
    return ok({
      id: 'movements',
      title: 'Ingresos y gastos',
      subtitle: `Del ${from} al ${to}${this.scopeSuffix(scope, locations)}`,
      ...this.scopeFields(scope), periodFrom: from, periodTo: to,
      generatedAt,
      columns: [
        { key: 'date', label: 'Fecha', type: 'date' },
        { key: 'kind', label: 'Tipo', type: 'text' },
        { key: 'category', label: 'Categoría', type: 'text' },
        { key: 'description', label: 'Descripción', type: 'text' },
        ...(showLocal ? [{ key: 'location', label: 'Local', type: 'text' as const }] : []),
        { key: 'payment', label: 'Método de pago', type: 'text' },
        { key: 'net', label: 'Base imponible', type: 'money' },
        { key: 'vat', label: 'IVA', type: 'money' },
        { key: 'total', label: 'Total', type: 'money' },
      ],
      rows,
      totals: { date: 'Ingresos − gastos (base)', net: list.value.totals.balance },
      notes: [
        'Solo incluye lo registrado a mano en Finanzas. Las compras de materia prima están en el informe de Compras.',
        'Brandium no calcula la liquidación de IVA.',
        ...(scope ? [`Solo movimientos registrados en ${scope.name ?? 'el local elegido'} (uno sin local cuenta en el principal). Los gastos comunes no se reparten entre locales: aparecen solo en el local donde se registraron.`] : []),
      ],
    });
  }

  private async result(generatedAt: string, p: ReportParams, scope: LocationFilter | null, locations: LocationRecord[]): Promise<ServiceResult<Report>> {
    const s = await this.deps.finance.summary({ ...(p.month ? { month: p.month } : {}), ...(p.months !== undefined ? { months: p.months } : {}), ...(scope ? { locationId: scope.id } : {}) });
    if (!s.ok) return s;
    const v = s.value;
    return ok({
      id: 'result',
      title: 'Resultado mensual',
      subtitle: `${v.months.length} meses hasta ${v.month}${this.scopeSuffix(scope, locations)}`,
      ...this.scopeFields(scope),
      periodFrom: v.months[0]?.month ?? null, periodTo: v.month,
      generatedAt,
      columns: [
        { key: 'month', label: 'Mes', type: 'text' },
        { key: 'income', label: 'Ingresos', type: 'money' },
        { key: 'rawMaterials', label: 'Materia prima', type: 'money' },
        { key: 'grossMargin', label: 'Margen bruto', type: 'money' },
        { key: 'expenses', label: 'Gastos', type: 'money' },
        { key: 'result', label: 'Resultado', type: 'money' },
        { key: 'resultPct', label: 'Margen', type: 'pct' },
        { key: 'foodCostPct', label: 'Food cost real', type: 'pct' },
      ],
      rows: v.months.map((m) => ({ month: m.month, income: m.income, rawMaterials: m.rawMaterials, grossMargin: m.grossMargin, expenses: m.expenses, result: m.result, resultPct: m.resultPct, foodCostPct: m.foodCostPct })),
      totals: { month: 'Total', income: v.totals.income, rawMaterials: v.totals.rawMaterials, grossMargin: v.totals.grossMargin, expenses: v.totals.expenses, result: v.totals.result, resultPct: v.totals.resultPct, foodCostPct: v.totals.foodCostPct },
      notes: [
        'Todo sin IVA. Materia prima = compras recibidas por fecha de compra (aproximación del coste de ventas, sin corregir existencias).',
        'Resultado = ingresos − materia prima − gastos. Margen y food cost real son % sobre ingresos; salen vacíos si el mes no tiene ingresos.',
        ...(scope ? [`Ingresos, materia prima y gastos solo de ${scope.name ?? 'el local elegido'} (lo registrado sin local cuenta en el principal). Los costes comunes no se reparten entre locales.`] : []),
      ],
    });
  }
}
