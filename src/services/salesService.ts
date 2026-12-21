import { randomUUID } from 'node:crypto';
import type { Repository } from '../data/repository.ts';
import type { SaleHistoryEntry, SaleProductMapping, SaleRecord, SalesStore } from '../sales/store.ts';
import {
  parseCsvTable, parseImportDate, parseImportNumber, parseXlsxTable,
  SalesImportError, type ImportTable,
} from '../sales/importParser.ts';
import { Decimal } from '../shared/engine/decimal.ts';
import {
  computeSaleAmounts, normalizeProductName, SALES_IMPORT_COLUMNS,
  type SaleAmounts, type SaleKind, type SaleSource,
} from '../shared/sales.ts';
import { hasPermission, type TenantContext } from '../shared/tenancy.ts';
import type { FieldErrors, RecipeView } from '../shared/types.ts';
import { DEFAULT_VAT_RATE, isRecord } from '../shared/validation.ts';
import { isValidDate } from '../shared/validationPurchasing.ts';
import type { KitchenService } from './kitchenService.ts';
import { buildZip } from './privacyService.ts';
import type { Report } from './reportsService.ts';
import { fail, ok, type ServiceResult } from './result.ts';
import type { LocationsStore } from '../locations/store.ts';
import { resolveLocationId } from '../locations/resolve.ts';

/**
 * Brandium Sales: ventas y devoluciones por plato/producto, importación del TPV
 * (CSV/Excel) y rentabilidad con coste histórico.
 *
 * - Coste histórico: cada registro congela el coste por ración vigente al
 *   registrarlo, importarlo o vincularlo (`costPerServingSnapshot`). Cambios
 *   posteriores de ingredientes o de la receta NO alteran registros pasados.
 * - Sin vincular no hay coste ni margen (null, nunca 0 inventado); esos
 *   registros cuentan en facturación y se avisa de cuántos son.
 * - El margen es BRUTO estimado (base imponible − materia prima estimada),
 *   nunca beneficio neto.
 * - Permisos: lectura `business:read`, escritura `business:write` (el empleado
 *   consulta pero no registra ni importa). El tenant sale siempre del contexto
 *   validado; ningún id del cliente cambia de empresa.
 * - No se bloquea por plan en el backend: como el resto de módulos, el
 *   entitlement `salesCsvImport` es comercial (Profesional/Grupo) y los límites
 *   solo se aplican donde BILLING_ENFORCE ya los aplica (usuarios/locales).
 */

export interface SalesDeps {
  sales: SalesStore;
  locations?: LocationsStore;
  repo: Repository;
  kitchen: KitchenService;
  now?: () => Date;
  newId?: () => string;
}

export interface SaleView extends SaleRecord {
  amounts: SaleAmounts;
  /** true si aún no está vinculado a una receta de Kitchen. */
  pendingLink: boolean;
}

export type SalesGroupBy = 'day' | 'week' | 'month';

export interface SalesPeriodTotals {
  records: number;
  saleRecords: number;
  returnRecords: number;
  unitsSold: string;
  unitsReturned: string;
  netUnits: string;
  /** Facturación bruta tras descuento, IVA incluido, devoluciones restando. */
  grossRevenue: string;
  netBase: string;
  vatAmount: string;
  /** Bruto / unidades netas; null si las unidades netas son 0. */
  averagePriceGross: string | null;
  linkedRecords: number;
  unlinkedRecords: number;
  /** Facturación bruta de los registros sin vincular (incluida en el total). */
  unlinkedGrossRevenue: string;
  costedRecords: number;
  /** Base imponible solo de registros con coste: denominador del margen %. */
  costedNetBase: string;
  estimatedCost: string | null;
  grossMargin: string | null;
  grossMarginPct: string | null;
}

export interface SalesEvolutionBucket extends SalesPeriodTotals {
  /** Día (YYYY-MM-DD), lunes de la semana (YYYY-MM-DD) o mes (YYYY-MM). */
  period: string;
}

export interface SalesDelta {
  absolute: string | null;
  /** Variación % frente al periodo anterior; null si el anterior era 0. */
  pct: string | null;
}

export interface SalesSummary {
  period: { from: string; to: string; days: number };
  groupBy: SalesGroupBy;
  totals: SalesPeriodTotals;
  previousPeriod: { from: string; to: string };
  previousTotals: SalesPeriodTotals;
  deltas: Record<'grossRevenue' | 'netBase' | 'vatAmount' | 'netUnits' | 'averagePriceGross' | 'estimatedCost' | 'grossMargin' | 'grossMarginPct', SalesDelta>;
  evolution: SalesEvolutionBucket[];
  warnings: string[];
  notes: string[];
}

export interface ProductProfitability {
  /** recipe:<id> si está vinculado; name:<normalizado> si está pendiente. */
  key: string;
  recipeId: string | null;
  productName: string;
  pendingLink: boolean;
  records: number;
  unitsSold: string;
  unitsReturned: string;
  netUnits: string;
  grossRevenue: string;
  netBase: string;
  vatAmount: string;
  averagePriceGross: string | null;
  costedRecords: number;
  estimatedCost: string | null;
  grossMargin: string | null;
  grossMarginPct: string | null;
  /** Margen bruto por unidad neta con coste; null sin coste o sin unidades. */
  marginPerUnit: string | null;
  /** Margen del producto / margen total del periodo × 100. */
  contributionPct: string | null;
  /** Base del producto / base total del periodo × 100. */
  revenueSharePct: string | null;
  evolution: Array<{
    period: string; netUnits: string; grossRevenue: string; netBase: string;
    estimatedCost: string | null; grossMargin: string | null;
  }>;
}

export interface ProductClassificationEntry {
  key: string;
  recipeId: string | null;
  productName: string;
  netUnits: string;
  netBase: string;
  grossMargin: string | null;
  grossMarginPct: string | null;
  marginPerUnit: string | null;
}

export interface SalesProducts {
  period: { from: string; to: string; days: number };
  groupBy: SalesGroupBy;
  totals: SalesPeriodTotals;
  products: ProductProfitability[];
  classifications: {
    bestSellers: ProductClassificationEntry[];
    mostProfitablePerUnit: ProductClassificationEntry[];
    highestContribution: ProductClassificationEntry[];
    lowestPerformance: ProductClassificationEntry[];
    highVolumeLowMargin: ProductClassificationEntry[];
    lowVolume: ProductClassificationEntry[];
  };
  classificationRules: Record<string, string>;
  warnings: string[];
  notes: string[];
}

export interface ImportRowPreview {
  row: number;
  status: 'valid' | 'error' | 'duplicate';
  errors: string[];
  warnings: string[];
  pendingLink: boolean;
  recipeId: string | null;
  recipeName: string | null;
  data: {
    date: string; productName: string; kind: SaleKind; quantity: string;
    unitPriceGross: string; vatRatePct: string; discountPct: string;
    externalId: string | null;
  } | null;
}

export interface ImportPreview {
  format: 'csv' | 'xlsx';
  total: number;
  valid: number;
  errors: number;
  duplicates: number;
  pending: number;
  linked: number;
  rows: ImportRowPreview[];
}

export interface ImportResult extends Omit<ImportPreview, 'valid'> {
  imported: number;
  rejected: number;
  importedIds: string[];
}

export const SALES_REPORT_TYPES = ['sales', 'products', 'evolution', 'contribution', 'low-performance'] as const;
export type SalesReportType = (typeof SALES_REPORT_TYPES)[number];

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_ROWS = 5_000;
const MAX_RANGE_DAYS = 1_827; // 5 años: acota la evolución diaria
const NOTES = [
  'Margen bruto estimado = base imponible − coste estimado de materia prima. No es beneficio neto (no incluye personal, alquiler ni otros gastos).',
  'El coste de cada registro es el vigente al registrarlo/importarlo/vincularlo (snapshot): no cambia aunque suban los ingredientes después.',
  'Los registros sin vincular cuentan en facturación pero no en coste ni margen.',
];

const dec = (s: string): Decimal => Decimal.parse(s);

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function diffDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function bucketKey(date: string, groupBy: SalesGroupBy): string {
  if (groupBy === 'month') return date.slice(0, 7);
  if (groupBy === 'day') return date;
  const d = new Date(`${date}T00:00:00Z`);
  const mondayOffset = (d.getUTCDay() + 6) % 7; // semana ISO: empieza el lunes
  return addDays(date, -mondayOffset);
}

function bucketKeys(from: string, to: string, groupBy: SalesGroupBy): string[] {
  const keys: string[] = [];
  if (groupBy === 'month') {
    let cursor = `${from.slice(0, 7)}-01`;
    while (cursor <= to) {
      keys.push(cursor.slice(0, 7));
      const d = new Date(`${cursor}T00:00:00Z`);
      d.setUTCMonth(d.getUTCMonth() + 1);
      cursor = d.toISOString().slice(0, 10);
    }
    return keys;
  }
  const step = groupBy === 'week' ? 7 : 1;
  let cursor = bucketKey(from, groupBy);
  const last = bucketKey(to, groupBy);
  while (cursor <= last) {
    keys.push(cursor);
    cursor = addDays(cursor, step);
  }
  return keys;
}

interface TotalsAcc {
  records: number; saleRecords: number; returnRecords: number;
  unitsSold: Decimal; unitsReturned: Decimal;
  gross: Decimal; netBase: Decimal; vat: Decimal;
  linked: number; unlinked: number; unlinkedGross: Decimal;
  costed: number; costedNetBase: Decimal; costedNetUnits: Decimal;
  cost: Decimal; margin: Decimal;
}

const emptyAcc = (): TotalsAcc => ({
  records: 0, saleRecords: 0, returnRecords: 0,
  unitsSold: Decimal.ZERO, unitsReturned: Decimal.ZERO,
  gross: Decimal.ZERO, netBase: Decimal.ZERO, vat: Decimal.ZERO,
  linked: 0, unlinked: 0, unlinkedGross: Decimal.ZERO,
  costed: 0, costedNetBase: Decimal.ZERO, costedNetUnits: Decimal.ZERO,
  cost: Decimal.ZERO, margin: Decimal.ZERO,
});

function accumulate(acc: TotalsAcc, r: SaleRecord): void {
  const a = computeSaleAmounts(r);
  acc.records++;
  if (r.kind === 'sale') { acc.saleRecords++; acc.unitsSold = acc.unitsSold.add(r.quantity); }
  else { acc.returnRecords++; acc.unitsReturned = acc.unitsReturned.add(r.quantity); }
  acc.gross = acc.gross.add(a.gross);
  acc.netBase = acc.netBase.add(a.netBase);
  acc.vat = acc.vat.add(a.vatAmount);
  if (r.recipeId) acc.linked++;
  else { acc.unlinked++; acc.unlinkedGross = acc.unlinkedGross.add(a.gross); }
  if (a.estimatedCost !== null && a.grossMargin !== null) {
    acc.costed++;
    acc.costedNetBase = acc.costedNetBase.add(a.netBase);
    acc.costedNetUnits = acc.costedNetUnits.add(a.signedQuantity);
    acc.cost = acc.cost.add(a.estimatedCost);
    acc.margin = acc.margin.add(a.grossMargin);
  }
}

function totalsOf(records: SaleRecord[]): SalesPeriodTotals {
  const acc = emptyAcc();
  for (const r of records) accumulate(acc, r);
  return finishTotals(acc);
}

function finishTotals(acc: TotalsAcc): SalesPeriodTotals {
  const netUnits = acc.unitsSold.sub(acc.unitsReturned);
  const hasCost = acc.costed > 0;
  return {
    records: acc.records,
    saleRecords: acc.saleRecords,
    returnRecords: acc.returnRecords,
    unitsSold: acc.unitsSold.toString(),
    unitsReturned: acc.unitsReturned.toString(),
    netUnits: netUnits.toString(),
    grossRevenue: acc.gross.toString(),
    netBase: acc.netBase.toString(),
    vatAmount: acc.vat.toString(),
    averagePriceGross: netUnits.isZero() ? null : acc.gross.div(netUnits).toString(),
    linkedRecords: acc.linked,
    unlinkedRecords: acc.unlinked,
    unlinkedGrossRevenue: acc.unlinkedGross.toString(),
    costedRecords: acc.costed,
    costedNetBase: acc.costedNetBase.toString(),
    estimatedCost: hasCost ? acc.cost.toString() : null,
    grossMargin: hasCost ? acc.margin.toString() : null,
    grossMarginPct: hasCost && !acc.costedNetBase.isZero()
      ? acc.margin.div(acc.costedNetBase).mul(100).toString() : null,
  };
}

const deltaOf = (current: string | null, previous: string | null): SalesDelta => {
  if (current === null || previous === null) return { absolute: null, pct: null };
  const diff = dec(current).sub(previous);
  return {
    absolute: diff.toString(),
    pct: dec(previous).isZero() ? null : diff.div(dec(previous).abs()).mul(100).toString(),
  };
};

function median(values: Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a.cmp(b));
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as Decimal)
    : (sorted[mid - 1] as Decimal).add(sorted[mid] as Decimal).div(2);
}

const view = (r: SaleRecord): SaleView => ({
  ...r, amounts: computeSaleAmounts(r), pendingLink: r.recipeId === null,
});

interface ValidatedSale {
  locationId?: unknown;
  date: string;
  recipeId: string | null;
  productName: string;
  externalId: string | null;
  kind: SaleKind;
  quantity: string;
  unitPriceGross: string;
  vatRatePct: string | null; // null = heredar de la receta o defecto
  discountPct: string;
  notes: string;
}

export class SalesService {
  private readonly d: SalesDeps;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: SalesDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  private today(): string {
    const n = this.now();
    return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
  }

  private canRead(ctx: TenantContext): boolean {
    return hasPermission(ctx.role, 'business:read');
  }

  private canWrite(ctx: TenantContext): boolean {
    return hasPermission(ctx.role, 'business:write');
  }

  private forbidden(): ServiceResult<never> {
    return fail(403, 'Tu rol no permite registrar ni importar ventas', { code: 'forbidden' });
  }

  private async history(
    ctx: TenantContext, saleId: string, action: SaleHistoryEntry['action'],
    before: SaleRecord | null, after: SaleRecord | null,
  ): Promise<void> {
    await this.d.sales.createHistory({
      id: this.newId(), tenantId: ctx.tenantId, saleId, action,
      before, after, userId: ctx.userId, createdAt: this.now().toISOString(),
    });
  }

  /** Recetas de la empresa con su coste por ración vigente (para snapshots). */
  private async recipeMap(): Promise<Map<string, RecipeView>> {
    const recipes = await this.d.kitchen.listRecipes();
    return new Map(recipes.map((r) => [r.id, r]));
  }

  // ───── Validación de entrada manual ─────

  private validateInput(input: unknown, base?: SaleRecord): ServiceResult<ValidatedSale> {
    if (!isRecord(input)) return fail(400, 'Datos no válidos');
    const errors: FieldErrors = {};
    const pick = (key: string, fallback: unknown): unknown =>
      (input[key] !== undefined ? input[key] : fallback);

    const dateRaw = pick('date', base?.date);
    const date = typeof dateRaw === 'string' ? dateRaw.trim() : '';
    if (!isValidDate(date)) errors.date = 'La fecha no es válida (YYYY-MM-DD)';
    else if (date > this.today()) errors.date = 'La fecha no puede ser futura';

    const recipeRaw = pick('recipeId', base?.recipeId ?? null);
    let recipeId: string | null = null;
    if (recipeRaw !== null && recipeRaw !== undefined && recipeRaw !== '') {
      if (typeof recipeRaw !== 'string' || !/^[0-9a-f-]{36}$/i.test(recipeRaw)) {
        errors.recipeId = 'La receta no es válida';
      } else recipeId = recipeRaw;
    }

    const nameRaw = pick('productName', base?.productName ?? '');
    const productName = typeof nameRaw === 'string' ? nameRaw.trim() : '';
    if (typeof nameRaw !== 'string' && nameRaw !== undefined) errors.productName = 'El producto no es válido';
    if (productName.length > 160) errors.productName = 'El producto no puede superar 160 caracteres';
    if (productName === '' && recipeId === null) {
      errors.productName = 'Escribe el producto o elige una receta';
    }

    const kindRaw = pick('kind', base?.kind ?? 'sale');
    const kind: SaleKind | null = kindRaw === 'sale' || kindRaw === 'venta' ? 'sale'
      : kindRaw === 'return' || kindRaw === 'devolucion' || kindRaw === 'devolución' ? 'return' : null;
    if (!kind) errors.kind = 'El tipo debe ser venta o devolución';

    const num = (
      key: string, label: string, fallback: unknown,
      opts: { min: number; minExclusive?: boolean; max: number },
    ): string => {
      const raw = pick(key, fallback);
      const parsed = typeof raw === 'string' || typeof raw === 'number' ? Decimal.tryParse(raw) : null;
      if (!parsed) { errors[key] = `${label} debe ser un número`; return ''; }
      if (opts.minExclusive ? parsed.lte(opts.min) : parsed.lt(opts.min)) {
        errors[key] = opts.minExclusive ? `${label} debe ser mayor que ${opts.min}` : `${label} no puede ser menor que ${opts.min}`;
        return '';
      }
      if (parsed.gt(opts.max)) { errors[key] = `${label} no puede superar ${opts.max}`; return ''; }
      return parsed.toString();
    };

    const quantity = num('quantity', 'Las unidades', base?.quantity, { min: 0, minExclusive: true, max: 1_000_000 });
    const unitPriceGross = num('unitPriceGross', 'El precio', base?.unitPriceGross, { min: 0, max: 1_000_000 });
    const discountPct = num('discountPct', 'El descuento', base?.discountPct ?? '0', { min: 0, max: 100 });

    let vatRatePct: string | null = null;
    const vatRaw = pick('vatRatePct', base?.vatRatePct);
    if (vatRaw !== undefined && vatRaw !== null && vatRaw !== '') {
      vatRatePct = num('vatRatePct', 'El IVA', vatRaw, { min: 0, max: 100 }) || null;
    }

    const extRaw = pick('externalId', base?.externalId ?? null);
    let externalId: string | null = null;
    if (extRaw !== null && extRaw !== undefined && extRaw !== '') {
      if (typeof extRaw !== 'string' || extRaw.trim().length > 120) {
        errors.externalId = 'El id externo no puede superar 120 caracteres';
      } else externalId = extRaw.trim();
    }

    const notesRaw = pick('notes', base?.notes ?? '');
    const notes = typeof notesRaw === 'string' ? notesRaw.trim() : '';
    if (typeof notesRaw !== 'string' || notes.length > 1000) {
      errors.notes = 'Las notas no pueden superar 1000 caracteres';
    }

    if (Object.keys(errors).length > 0 || !kind) return fail(400, 'Revisa los datos', { errors });
    return ok({
      locationId: pick('locationId', base?.locationId ?? undefined),
      date, recipeId, productName, externalId, kind,
      quantity, unitPriceGross, vatRatePct, discountPct, notes,
    });
  }

  /** El id externo no puede repetirse entre registros activos de la empresa. */
  private async assertExternalFree(externalId: string | null, excludeId?: string): Promise<ServiceResult<null>> {
    if (!externalId) return ok(null);
    const all = await this.d.sales.listSales();
    if (all.some((r) => r.externalId === externalId && r.id !== excludeId)) {
      return fail(409, `Ya existe una venta con el id externo «${externalId}»`, { code: 'duplicate_external_id' });
    }
    return ok(null);
  }

  // ───── CRUD manual ─────

  async create(ctx: TenantContext, input: unknown): Promise<ServiceResult<SaleView>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    const v = this.validateInput(input);
    if (!v.ok) return v;
    const recipes = await this.recipeMap();
    const recipe = v.value.recipeId ? recipes.get(v.value.recipeId) : undefined;
    if (v.value.recipeId && !recipe) return fail(400, 'La receta no existe en esta empresa', { errors: { recipeId: 'La receta no existe' } });
    const free = await this.assertExternalFree(v.value.externalId);
    if (!free.ok) return free;
    const loc = await resolveLocationId(this.d.locations, ctx.tenantId, v.value.locationId);
    if (!loc.ok) return loc;
    const stamp = this.now().toISOString();
    const record: SaleRecord = {
      id: this.newId(), tenantId: ctx.tenantId, locationId: loc.value, date: v.value.date,
      recipeId: v.value.recipeId,
      productName: v.value.productName || (recipe as RecipeView).name,
      externalId: v.value.externalId, source: 'manual', kind: v.value.kind,
      quantity: v.value.quantity, unitPriceGross: v.value.unitPriceGross,
      vatRatePct: v.value.vatRatePct ?? recipe?.vatRatePct ?? DEFAULT_VAT_RATE,
      discountPct: v.value.discountPct,
      // Snapshot: coste vigente ahora; no se recalcula si cambian los ingredientes.
      costPerServingSnapshot: recipe ? recipe.costPerServing : null,
      notes: v.value.notes, createdBy: ctx.userId,
      createdAt: stamp, updatedAt: stamp, deletedAt: null,
    };
    await this.d.repo.transaction(async () => {
      await this.d.sales.createSale(record);
      await this.history(ctx, record.id, 'create', null, record);
    });
    return ok(view(record));
  }

  async list(
    ctx: TenantContext,
    filter: { locationId?: string; from?: string; to?: string; recipeId?: string; pending?: boolean; kind?: string; source?: string; q?: string; limit?: number; offset?: number } = {},
  ): Promise<ServiceResult<{ sales: SaleView[]; count: number; pendingCount: number }>> {
    if (!this.canRead(ctx)) return this.forbidden();
    const range = this.validateRange(filter.from, filter.to, true);
    if (!range.ok) return range;
    if (filter.recipeId && !/^[0-9a-f-]{36}$/i.test(filter.recipeId)) {
      return fail(400, 'La receta no es válida');
    }
    if (filter.kind && filter.kind !== 'sale' && filter.kind !== 'return') return fail(400, 'Tipo no válido');
    if (filter.source && !['manual', 'csv', 'xlsx'].includes(filter.source)) return fail(400, 'Origen no válido');
    const limit = filter.limit === undefined ? 1000 : filter.limit;
    const offset = filter.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000 || !Number.isInteger(offset) || offset < 0) {
      return fail(400, 'Paginación no válida (limit 1-5000, offset >= 0)');
    }
    let records = await this.d.sales.listSales({
      ...(filter.locationId ? { locationId: filter.locationId } : {}),
      ...(filter.from ? { from: filter.from } : {}),
      ...(filter.to ? { to: filter.to } : {}),
      ...(filter.recipeId ? { recipeId: filter.recipeId } : {}),
      ...(filter.pending ? { pendingOnly: true } : {}),
      ...(filter.kind ? { kind: filter.kind as SaleKind } : {}),
      ...(filter.source ? { source: filter.source as SaleSource } : {}),
    });
    if (filter.q) {
      const needle = normalizeProductName(filter.q);
      records = records.filter((r) => normalizeProductName(r.productName).includes(needle));
    }
    const pendingCount = records.filter((r) => r.recipeId === null).length;
    return ok({
      sales: records.slice(offset, offset + limit).map(view),
      count: records.length,
      pendingCount,
    });
  }

  async get(ctx: TenantContext, id: string): Promise<ServiceResult<SaleView>> {
    if (!this.canRead(ctx)) return this.forbidden();
    const record = await this.d.sales.getSale(id);
    if (!record) return fail(404, 'La venta no existe');
    return ok(view(record));
  }

  async update(ctx: TenantContext, id: string, input: unknown): Promise<ServiceResult<SaleView>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    const current = await this.d.sales.getSale(id);
    if (!current) return fail(404, 'La venta no existe');
    const v = this.validateInput(input, current);
    if (!v.ok) return v;
    const recipes = await this.recipeMap();
    const recipe = v.value.recipeId ? recipes.get(v.value.recipeId) : undefined;
    if (v.value.recipeId && !recipe) return fail(400, 'La receta no existe en esta empresa', { errors: { recipeId: 'La receta no existe' } });
    const free = await this.assertExternalFree(v.value.externalId, id);
    if (!free.ok) return free;
    const loc = await resolveLocationId(this.d.locations, ctx.tenantId, v.value.locationId, current.locationId ?? null);
    if (!loc.ok) return loc;
    // Snapshot: solo se recaptura si cambia la receta vinculada. Editar fecha,
    // unidades o precio conserva el coste histórico original.
    const recipeChanged = v.value.recipeId !== current.recipeId;
    const updated: SaleRecord = {
      ...current, locationId: loc.value,
      date: v.value.date, recipeId: v.value.recipeId,
      productName: v.value.productName || (recipe as RecipeView).name,
      externalId: v.value.externalId, kind: v.value.kind,
      quantity: v.value.quantity, unitPriceGross: v.value.unitPriceGross,
      vatRatePct: v.value.vatRatePct ?? current.vatRatePct,
      discountPct: v.value.discountPct, notes: v.value.notes,
      costPerServingSnapshot: recipeChanged
        ? (recipe ? recipe.costPerServing : null)
        : current.costPerServingSnapshot,
      updatedAt: this.now().toISOString(),
    };
    await this.d.repo.transaction(async () => {
      await this.d.sales.updateSale(updated);
      await this.history(ctx, id, 'update', current, updated);
    });
    return ok(view(updated));
  }

  async remove(ctx: TenantContext, id: string): Promise<ServiceResult<SaleView>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    const current = await this.d.sales.getSale(id);
    if (!current) return fail(404, 'La venta no existe');
    const stamp = this.now().toISOString();
    const deleted: SaleRecord = { ...current, deletedAt: stamp, updatedAt: stamp };
    await this.d.repo.transaction(async () => {
      await this.d.sales.updateSale(deleted);
      await this.history(ctx, id, 'delete', current, deleted);
    });
    return ok(view(deleted));
  }

  /**
   * Vincula un registro pendiente (o lo revincula) a una receta: captura el
   * coste por ración vigente en este momento como snapshot y guarda la
   * correspondencia nombre del TPV → receta para futuras importaciones.
   */
  async link(ctx: TenantContext, id: string, input: unknown): Promise<ServiceResult<SaleView>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    if (!isRecord(input) || typeof input.recipeId !== 'string') {
      return fail(400, 'Elige la receta a vincular', { errors: { recipeId: 'Elige la receta' } });
    }
    const current = await this.d.sales.getSale(id);
    if (!current) return fail(404, 'La venta no existe');
    const recipes = await this.recipeMap();
    const recipe = recipes.get(input.recipeId);
    if (!recipe) return fail(400, 'La receta no existe en esta empresa', { errors: { recipeId: 'La receta no existe' } });
    const saveMapping = input.saveMapping !== false;
    if (current.recipeId === recipe.id && current.costPerServingSnapshot !== null) {
      // Ya vinculado a esa receta: no se recaptura el coste histórico.
      if (saveMapping) await this.saveMapping(ctx, current.productName, recipe.id);
      return ok(view(current));
    }
    const updated: SaleRecord = {
      ...current, recipeId: recipe.id,
      costPerServingSnapshot: recipe.costPerServing,
      updatedAt: this.now().toISOString(),
    };
    await this.d.repo.transaction(async () => {
      await this.d.sales.updateSale(updated);
      await this.history(ctx, id, 'link', current, updated);
      if (saveMapping) await this.saveMapping(ctx, current.productName, recipe.id);
    });
    return ok(view(updated));
  }

  private async saveMapping(ctx: TenantContext, externalName: string, recipeId: string): Promise<void> {
    const stamp = this.now().toISOString();
    const normalizedName = normalizeProductName(externalName);
    const existing = (await this.d.sales.listMappings()).find((m) => m.normalizedName === normalizedName);
    await this.d.sales.upsertMapping({
      id: existing?.id ?? this.newId(), tenantId: ctx.tenantId,
      externalName: externalName.trim(), normalizedName, recipeId,
      createdAt: existing?.createdAt ?? stamp, updatedAt: stamp,
    });
  }

  async historyOf(ctx: TenantContext, id: string): Promise<ServiceResult<SaleHistoryEntry[]>> {
    if (!this.canRead(ctx)) return this.forbidden();
    const record = await this.d.sales.getSale(id, true);
    if (!record) return fail(404, 'La venta no existe');
    return ok(await this.d.sales.listHistory(id));
  }

  // ───── Correspondencias TPV → receta ─────

  async mappings(ctx: TenantContext): Promise<ServiceResult<{ mappings: SaleProductMapping[] }>> {
    if (!this.canRead(ctx)) return this.forbidden();
    return ok({ mappings: await this.d.sales.listMappings() });
  }

  /**
   * PUT /mappings: upsert de una o varias correspondencias
   * ({mappings:[{externalName, recipeId}]}) o borrado con recipeId null.
   */
  async putMappings(ctx: TenantContext, input: unknown): Promise<ServiceResult<{ mappings: SaleProductMapping[] }>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    if (!isRecord(input)) return fail(400, 'Datos no válidos');
    const list = Array.isArray(input.mappings) ? input.mappings : [input];
    if (list.length === 0 || list.length > 500) return fail(400, 'Envía entre 1 y 500 correspondencias');
    const recipes = await this.recipeMap();
    const errors: FieldErrors = {};
    const ops: Array<{ externalName: string; recipeId: string | null }> = [];
    list.forEach((item, i) => {
      if (!isRecord(item)) { errors[`mappings.${i}`] = 'Correspondencia no válida'; return; }
      const externalName = typeof item.externalName === 'string' ? item.externalName.trim()
        : typeof item.productName === 'string' ? item.productName.trim() : '';
      if (!externalName || externalName.length > 160 || normalizeProductName(externalName) === '') {
        errors[`mappings.${i}.externalName`] = 'Escribe el nombre del producto en el TPV';
        return;
      }
      const recipeId = item.recipeId === null || item.recipeId === '' || item.recipeId === undefined
        ? null : item.recipeId;
      if (recipeId !== null && (typeof recipeId !== 'string' || !recipes.has(recipeId))) {
        errors[`mappings.${i}.recipeId`] = 'La receta no existe en esta empresa';
        return;
      }
      ops.push({ externalName, recipeId: recipeId as string | null });
    });
    if (Object.keys(errors).length > 0) return fail(400, 'Revisa las correspondencias', { errors });
    await this.d.repo.transaction(async () => {
      for (const op of ops) {
        if (op.recipeId === null) await this.d.sales.deleteMapping(normalizeProductName(op.externalName));
        else await this.saveMapping(ctx, op.externalName, op.recipeId);
      }
    });
    return ok({ mappings: await this.d.sales.listMappings() });
  }

  // ───── Periodos ─────

  private validateRange(
    from: string | undefined, to: string | undefined, optional = false,
  ): ServiceResult<{ from: string; to: string; days: number }> {
    const today = this.today();
    const f = from ?? (optional ? undefined : `${today.slice(0, 7)}-01`);
    const t = to ?? (optional ? undefined : today);
    if (optional && f === undefined && t === undefined) return ok({ from: '', to: '', days: 0 });
    if (!f || !isValidDate(f)) return fail(400, 'La fecha inicial no es válida (YYYY-MM-DD)');
    if (!t || !isValidDate(t)) return fail(400, 'La fecha final no es válida (YYYY-MM-DD)');
    if (f > t) return fail(400, 'La fecha inicial es posterior a la final');
    const days = diffDays(f, t) + 1;
    if (days > MAX_RANGE_DAYS) return fail(400, 'El periodo no puede superar 5 años');
    return ok({ from: f, to: t, days });
  }

  private parseGroupBy(raw: string | undefined, days: number): ServiceResult<SalesGroupBy> {
    if (raw === undefined || raw === '') {
      return ok(days <= 62 ? 'day' : days <= 370 ? 'week' : 'month');
    }
    if (raw === 'day' || raw === 'week' || raw === 'month') return ok(raw);
    if (raw === 'dia' || raw === 'día') return ok('day');
    if (raw === 'semana') return ok('week');
    if (raw === 'mes') return ok('month');
    return fail(400, 'La agrupación debe ser day, week o month');
  }

  // ───── Análisis ─────

  private warningsFor(totals: SalesPeriodTotals): string[] {
    const warnings: string[] = [];
    if (totals.unlinkedRecords > 0) {
      warnings.push(
        `${totals.unlinkedRecords} registro(s) sin vincular a una receta: cuentan en facturación `
        + `(${totals.unlinkedGrossRevenue} € brutos) pero no en coste ni margen. Vincúlalos para completar el análisis.`,
      );
    }
    if (totals.records > 0 && totals.costedRecords === 0) {
      warnings.push('Ningún registro del periodo tiene coste: el margen no se puede calcular todavía.');
    }
    return warnings;
  }

  async summary(
    ctx: TenantContext,
    params: { from?: string; to?: string; groupBy?: string; locationId?: string } = {},
  ): Promise<ServiceResult<SalesSummary>> {
    if (!this.canRead(ctx)) return this.forbidden();
    const range = this.validateRange(params.from, params.to);
    if (!range.ok) return range;
    const { from, to, days } = range.value;
    const group = this.parseGroupBy(params.groupBy, days);
    if (!group.ok) return group;
    const groupBy = group.value;

    const prevTo = addDays(from, -1);
    const prevFrom = addDays(prevTo, -(days - 1));
    const locFilter = params.locationId ? { locationId: params.locationId } : {};
    const [records, previous] = await Promise.all([
      this.d.sales.listSales({ from, to, ...locFilter }),
      this.d.sales.listSales({ from: prevFrom, to: prevTo, ...locFilter }),
    ]);
    const totals = totalsOf(records);
    const previousTotals = totalsOf(previous);

    const byBucket = new Map<string, SaleRecord[]>();
    for (const r of records) {
      const key = bucketKey(r.date, groupBy);
      byBucket.set(key, [...(byBucket.get(key) ?? []), r]);
    }
    const evolution = bucketKeys(from, to, groupBy).map((period) => ({
      period, ...totalsOf(byBucket.get(period) ?? []),
    }));

    return ok({
      period: { from, to, days },
      groupBy,
      totals,
      previousPeriod: { from: prevFrom, to: prevTo },
      previousTotals,
      deltas: {
        grossRevenue: deltaOf(totals.grossRevenue, previousTotals.grossRevenue),
        netBase: deltaOf(totals.netBase, previousTotals.netBase),
        vatAmount: deltaOf(totals.vatAmount, previousTotals.vatAmount),
        netUnits: deltaOf(totals.netUnits, previousTotals.netUnits),
        averagePriceGross: deltaOf(totals.averagePriceGross, previousTotals.averagePriceGross),
        estimatedCost: deltaOf(totals.estimatedCost, previousTotals.estimatedCost),
        grossMargin: deltaOf(totals.grossMargin, previousTotals.grossMargin),
        // El % de margen se compara en puntos porcentuales (absolute), sin % relativo.
        grossMarginPct: {
          absolute: totals.grossMarginPct !== null && previousTotals.grossMarginPct !== null
            ? dec(totals.grossMarginPct).sub(previousTotals.grossMarginPct).toString() : null,
          pct: null,
        },
      },
      evolution,
      warnings: this.warningsFor(totals),
      notes: NOTES,
    });
  }

  async products(
    ctx: TenantContext,
    params: { from?: string; to?: string; groupBy?: string; locationId?: string } = {},
  ): Promise<ServiceResult<SalesProducts>> {
    if (!this.canRead(ctx)) return this.forbidden();
    const range = this.validateRange(params.from, params.to);
    if (!range.ok) return range;
    const { from, to, days } = range.value;
    const group = this.parseGroupBy(params.groupBy, days);
    if (!group.ok) return group;
    const groupBy = group.value;

    const [records, recipes] = await Promise.all([
      this.d.sales.listSales({ from, to, ...(params.locationId ? { locationId: params.locationId } : {}) }),
      this.recipeMap(),
    ]);
    const totals = totalsOf(records);
    const keys = bucketKeys(from, to, groupBy);

    const groups = new Map<string, SaleRecord[]>();
    for (const r of records) {
      const key = r.recipeId ? `recipe:${r.recipeId}` : `name:${normalizeProductName(r.productName)}`;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }

    const totalMargin = totals.grossMargin === null ? null : dec(totals.grossMargin);
    const totalBase = dec(totals.netBase);
    const products: ProductProfitability[] = [...groups.entries()].map(([key, rows]) => {
      const acc = emptyAcc();
      for (const r of rows) accumulate(acc, r);
      const t = finishTotals(acc);
      const recipeId = rows[0]?.recipeId ?? null;
      const recipe = recipeId ? recipes.get(recipeId) : undefined;
      const byBucket = new Map<string, SaleRecord[]>();
      for (const r of rows) {
        const bk = bucketKey(r.date, groupBy);
        byBucket.set(bk, [...(byBucket.get(bk) ?? []), r]);
      }
      return {
        key,
        recipeId,
        productName: recipe?.name ?? (rows[0]?.productName ?? key),
        pendingLink: recipeId === null,
        records: t.records,
        unitsSold: t.unitsSold,
        unitsReturned: t.unitsReturned,
        netUnits: t.netUnits,
        grossRevenue: t.grossRevenue,
        netBase: t.netBase,
        vatAmount: t.vatAmount,
        averagePriceGross: t.averagePriceGross,
        costedRecords: t.costedRecords,
        estimatedCost: t.estimatedCost,
        grossMargin: t.grossMargin,
        grossMarginPct: t.grossMarginPct,
        marginPerUnit: t.grossMargin !== null && !acc.costedNetUnits.isZero()
          ? dec(t.grossMargin).div(acc.costedNetUnits).toString() : null,
        contributionPct: t.grossMargin !== null && totalMargin !== null && !totalMargin.isZero()
          ? dec(t.grossMargin).div(totalMargin).mul(100).toString() : null,
        revenueSharePct: totalBase.isZero() ? null : dec(t.netBase).div(totalBase).mul(100).toString(),
        evolution: keys.map((period) => {
          const bt = totalsOf(byBucket.get(period) ?? []);
          return {
            period, netUnits: bt.netUnits, grossRevenue: bt.grossRevenue,
            netBase: bt.netBase, estimatedCost: bt.estimatedCost, grossMargin: bt.grossMargin,
          };
        }),
      };
    }).sort((a, b) => dec(b.netBase).cmp(a.netBase) || a.productName.localeCompare(b.productName, 'es'));

    return ok({
      period: { from, to, days },
      groupBy,
      totals,
      products,
      classifications: classifyProducts(products),
      classificationRules: CLASSIFICATION_RULES,
      warnings: this.warningsFor(totals),
      notes: NOTES,
    });
  }

  // ───── Importación CSV / XLSX ─────

  /**
   * Analiza el fichero sin importar nada: validación por fila, duplicados
   * (id externo o huella exacta) y resolución de receta (mapping explícito >
   * mapping guardado > nombre exacto de receta, del producto o de la columna
   * receta). Sin correspondencia la fila es válida pero queda pendiente.
   */
  private async analyzeImport(
    ctx: TenantContext, input: unknown,
  ): Promise<ServiceResult<{ preview: ImportPreview; planned: Array<{ row: ImportRowPreview; record: SaleRecord }> ; explicitMappings: Array<{ externalName: string; recipeId: string }> }>> {
    if (!isRecord(input)) return fail(400, 'Datos no válidos');
    const filename = typeof input.filename === 'string' ? input.filename : '';
    let bytes: Uint8Array | null = null;
    let text: string | null = null;
    if (typeof input.contentBase64 === 'string' && input.contentBase64 !== '') {
      bytes = decodeBase64(input.contentBase64);
      if (!bytes) return fail(400, 'El contenido del fichero no es válido (base64)');
    } else if (typeof input.content === 'string' && input.content !== '') {
      text = input.content;
      bytes = new TextEncoder().encode(text);
    } else {
      return fail(400, 'Envía el fichero en contentBase64 (o content para CSV)');
    }
    if (bytes.length > MAX_IMPORT_BYTES) {
      return fail(400, `El fichero supera el límite de ${MAX_IMPORT_BYTES / (1024 * 1024)} MB`);
    }
    const formatRaw = typeof input.format === 'string' ? input.format.toLowerCase() : '';
    const isZip = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b; // PK
    const format: 'csv' | 'xlsx' = formatRaw === 'xlsx' || filename.toLowerCase().endsWith('.xlsx') || isZip
      ? 'xlsx' : 'csv';
    if (formatRaw && formatRaw !== 'csv' && formatRaw !== 'xlsx') {
      return fail(400, 'El formato debe ser csv o xlsx');
    }

    let table: ImportTable;
    try {
      table = format === 'xlsx'
        ? parseXlsxTable(bytes)
        : parseCsvTable(text ?? new TextDecoder().decode(bytes));
    } catch (err) {
      if (err instanceof SalesImportError) return fail(400, err.message);
      throw err;
    }
    if (table.rows.length > MAX_IMPORT_ROWS) {
      return fail(400, `El fichero supera el límite de ${MAX_IMPORT_ROWS} filas`);
    }
    const columns = mapImportColumns(table.headers);
    if (!columns) {
      return fail(400,
        'Faltan columnas obligatorias. La cabecera debe incluir fecha, producto, unidades y precio '
        + `(plantilla: ${SALES_IMPORT_COLUMNS.join(', ')})`);
    }

    const loc = await resolveLocationId(this.d.locations, ctx.tenantId, input.locationId);
    if (!loc.ok) return loc;
    const importLocationId = loc.value;
    const recipes = await this.recipeMap();
    const recipeByName = new Map<string, RecipeView>();
    for (const r of recipes.values()) recipeByName.set(normalizeProductName(r.name), r);
    const savedMappings = new Map(
      (await this.d.sales.listMappings()).map((m) => [m.normalizedName, m.recipeId]),
    );

    // Correspondencias explícitas enviadas con la importación.
    const explicit = new Map<string, string>();
    const explicitMappings: Array<{ externalName: string; recipeId: string }> = [];
    const rawMappings = input.mappings;
    const mappingEntries: Array<[string, unknown]> = Array.isArray(rawMappings)
      ? rawMappings.map((m) => (isRecord(m)
        ? [String(m.externalName ?? m.productName ?? ''), m.recipeId] as [string, unknown]
        : ['', null] as [string, unknown]))
      : isRecord(rawMappings) ? Object.entries(rawMappings) : [];
    for (const [name, recipeId] of mappingEntries) {
      if (!name.trim() || typeof recipeId !== 'string' || !recipes.has(recipeId)) {
        return fail(400, `La correspondencia para «${name}» apunta a una receta que no existe`);
      }
      explicit.set(normalizeProductName(name), recipeId);
      explicitMappings.push({ externalName: name.trim(), recipeId });
    }

    const existing = await this.d.sales.listSales();
    const existingExternal = new Set(existing.map((r) => r.externalId).filter(Boolean) as string[]);
    const fingerprint = (r: {
      date: string; productName: string; quantity: string;
      unitPriceGross: string; kind: SaleKind; discountPct: string;
    }): string => [
      r.date, normalizeProductName(r.productName), dec(r.quantity).toString(),
      dec(r.unitPriceGross).toString(), r.kind, dec(r.discountPct).toString(),
    ].join('|');
    const existingFingerprints = new Set(existing.map(fingerprint));
    const seenExternal = new Set<string>();
    const seenFingerprints = new Set<string>();

    const cell = (cells: string[], key: string): string => {
      const idx = columns[key];
      return idx === undefined ? '' : (cells[idx] ?? '').trim();
    };

    const rows: ImportRowPreview[] = [];
    const planned: Array<{ row: ImportRowPreview; record: SaleRecord }> = [];
    const stamp = this.now().toISOString();
    const today = this.today();

    for (const { row, cells } of table.rows) {
      const errors: string[] = [];
      const warnings: string[] = [];
      const date = parseImportDate(cell(cells, 'date'));
      if (!date) errors.push('Fecha no válida (YYYY-MM-DD o DD/MM/YYYY)');
      else if (date > today) errors.push('La fecha es futura');
      const productName = cell(cells, 'product');
      if (!productName) errors.push('Falta el producto');
      if (productName.length > 160) errors.push('El producto supera 160 caracteres');

      const quantity = parseImportNumber(cell(cells, 'quantity'));
      if (quantity === null || dec(quantity).lte(0) || dec(quantity).gt(1_000_000)) {
        errors.push('Las unidades deben ser un número mayor que 0');
      }
      const unitPriceGross = parseImportNumber(cell(cells, 'price'));
      if (unitPriceGross === null || dec(unitPriceGross).lt(0) || dec(unitPriceGross).gt(1_000_000)) {
        errors.push('El precio debe ser un número mayor o igual que 0');
      }
      const discountRaw = cell(cells, 'discount');
      const discountPct = discountRaw === '' ? '0' : parseImportNumber(discountRaw);
      if (discountPct === null || dec(discountPct).lt(0) || dec(discountPct).gt(100)) {
        errors.push('El descuento debe estar entre 0 y 100');
      }
      const vatRaw = cell(cells, 'vat');
      const vatParsed = vatRaw === '' ? null : parseImportNumber(vatRaw);
      if (vatRaw !== '' && (vatParsed === null || dec(vatParsed).lt(0) || dec(vatParsed).gt(100))) {
        errors.push('El IVA debe estar entre 0 y 100');
      }
      const kindRaw = normalizeProductName(cell(cells, 'kind'));
      const kind: SaleKind | null = kindRaw === '' || kindRaw === 'venta' || kindRaw === 'sale' ? 'sale'
        : kindRaw === 'devolucion' || kindRaw === 'return' ? 'return' : null;
      if (!kind) errors.push('El tipo debe ser venta o devolucion');
      const externalId = cell(cells, 'externalId') || null;
      if (externalId && externalId.length > 120) errors.push('El id externo supera 120 caracteres');

      if (errors.length > 0 || !date || !kind || quantity === null || unitPriceGross === null || discountPct === null) {
        rows.push({
          row, status: 'error', errors, warnings,
          pendingLink: false, recipeId: null, recipeName: null, data: null,
        });
        continue;
      }

      // Duplicados: por id externo, o sin id por huella exacta ya existente o
      // repetida dentro del propio fichero.
      const data = { date, productName, kind, quantity, unitPriceGross, discountPct };
      const fp = fingerprint(data);
      const isDuplicate = externalId
        ? existingExternal.has(externalId) || seenExternal.has(externalId)
        : existingFingerprints.has(fp) || seenFingerprints.has(fp);
      if (externalId) seenExternal.add(externalId);
      seenFingerprints.add(fp);
      if (isDuplicate) {
        rows.push({
          row, status: 'duplicate',
          errors: [externalId
            ? `Duplicada: ya existe una venta con id externo «${externalId}»`
            : 'Duplicada: misma fecha, producto, unidades, precio, tipo y descuento que otra ya registrada'],
          warnings, pendingLink: false, recipeId: null, recipeName: null,
          data: { ...data, vatRatePct: vatParsed ?? DEFAULT_VAT_RATE, externalId },
        });
        continue;
      }

      // Resolución de receta: explícita > guardada > nombre exacto (producto o columna receta).
      const normalized = normalizeProductName(productName);
      const recipeColumn = cell(cells, 'recipe');
      let recipe: RecipeView | undefined;
      const mappedId = explicit.get(normalized) ?? savedMappings.get(normalized);
      if (mappedId) recipe = recipes.get(mappedId);
      if (!recipe && recipeColumn) {
        recipe = recipeByName.get(normalizeProductName(recipeColumn));
        if (!recipe) warnings.push(`La receta «${recipeColumn}» no existe: queda pendiente de vinculación`);
      }
      if (!recipe) recipe = recipeByName.get(normalized);
      const vatRatePct = vatParsed ?? recipe?.vatRatePct ?? DEFAULT_VAT_RATE;

      const preview: ImportRowPreview = {
        row, status: 'valid', errors: [], warnings,
        pendingLink: !recipe, recipeId: recipe?.id ?? null, recipeName: recipe?.name ?? null,
        data: { ...data, vatRatePct, externalId },
      };
      rows.push(preview);
      planned.push({
        row: preview,
        record: {
          id: this.newId(), tenantId: ctx.tenantId, locationId: importLocationId, date,
          recipeId: recipe?.id ?? null, productName, externalId,
          source: format, kind, quantity, unitPriceGross, vatRatePct, discountPct,
          // Snapshot al importar: coste vigente hoy, aunque la venta sea antigua.
          costPerServingSnapshot: recipe ? recipe.costPerServing : null,
          notes: '', createdBy: ctx.userId,
          createdAt: stamp, updatedAt: stamp, deletedAt: null,
        },
      });
    }

    const preview: ImportPreview = {
      format,
      total: rows.length,
      valid: rows.filter((r) => r.status === 'valid').length,
      errors: rows.filter((r) => r.status === 'error').length,
      duplicates: rows.filter((r) => r.status === 'duplicate').length,
      pending: rows.filter((r) => r.status === 'valid' && r.pendingLink).length,
      linked: rows.filter((r) => r.status === 'valid' && !r.pendingLink).length,
      rows,
    };
    return ok({ preview, planned, explicitMappings });
  }

  /** Vista previa sin importar: errores por fila, duplicados y pendientes. */
  async importPreview(ctx: TenantContext, input: unknown): Promise<ServiceResult<ImportPreview>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    const analyzed = await this.analyzeImport(ctx, input);
    if (!analyzed.ok) return analyzed;
    return ok(analyzed.value.preview);
  }

  /** Importa las filas válidas (incluidas las pendientes) y guarda los mappings explícitos. */
  async importSales(ctx: TenantContext, input: unknown): Promise<ServiceResult<ImportResult>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    const analyzed = await this.analyzeImport(ctx, input);
    if (!analyzed.ok) return analyzed;
    const { preview, planned, explicitMappings } = analyzed.value;
    await this.d.repo.transaction(async () => {
      for (const m of explicitMappings) await this.saveMapping(ctx, m.externalName, m.recipeId);
      for (const { record } of planned) {
        await this.d.sales.createSale(record);
        await this.history(ctx, record.id, 'import', null, record);
      }
    });
    const { valid: _valid, ...rest } = preview;
    return ok({
      ...rest,
      imported: planned.length,
      rejected: preview.errors,
      importedIds: planned.map((p) => p.record.id),
    });
  }

  // ───── Plantillas ─────

  /** Plantilla CSV para Excel en español: BOM, separador ; y solo la cabecera. */
  templateCsv(): string {
    return `﻿${SALES_IMPORT_COLUMNS.join(';')}\r\n`;
  }

  /** Plantilla XLSX mínima y válida (OOXML sin comprimir vía buildZip). */
  templateXlsx(): Uint8Array {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const col = (i: number) => String.fromCharCode(65 + i);
    const headerCells = SALES_IMPORT_COLUMNS
      .map((h, i) => `<c r="${col(i)}1" t="inlineStr"><is><t>${esc(h)}</t></is></c>`)
      .join('');
    return buildZip([
      {
        name: '[Content_Types].xml',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
          + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
          + '<Default Extension="xml" ContentType="application/xml"/>'
          + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
          + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
          + '</Types>',
      },
      {
        name: '_rels/.rels',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
          + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
          + '</Relationships>',
      },
      {
        name: 'xl/workbook.xml',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
          + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
          + '<sheets><sheet name="Ventas" sheetId="1" r:id="rId1"/></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
          + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
          + '</Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
          + `<sheetData><row r="1">${headerCells}</row></sheetData></worksheet>`,
      },
    ]);
  }

  // ───── Informes CSV ─────

  async report(
    ctx: TenantContext, type: string,
    params: { from?: string; to?: string; groupBy?: string; locationId?: string } = {},
  ): Promise<ServiceResult<Report>> {
    if (!this.canRead(ctx)) return this.forbidden();
    const aliases: Record<string, SalesReportType> = {
      sales: 'sales', ventas: 'sales',
      products: 'products', rentabilidad: 'products', platos: 'products',
      evolution: 'evolution', evolucion: 'evolution', 'evolución': 'evolution', ingresos: 'evolution',
      contribution: 'contribution', contribucion: 'contribution', 'contribución': 'contribution', margen: 'contribution',
      'low-performance': 'low-performance', 'bajo-rendimiento': 'low-performance',
    };
    const reportType = aliases[type.toLowerCase()];
    if (!reportType) {
      return fail(400, `Tipo de informe no válido (usa ${SALES_REPORT_TYPES.join(', ')})`);
    }
    const range = this.validateRange(params.from, params.to);
    if (!range.ok) return range;
    const { from, to } = range.value;
    const generatedAt = this.now().toISOString();
    const subtitle = `Del ${from} al ${to}. Margen bruto estimado, nunca beneficio neto.`;
    const base = { id: `sales-${reportType}`, subtitle, generatedAt, notes: NOTES };

    if (reportType === 'sales') {
      const records = await this.d.sales.listSales({ from, to, ...(params.locationId ? { locationId: params.locationId } : {}) });
      const totals = totalsOf(records);
      return ok({
        ...base, title: 'Ventas',
        columns: [
          { key: 'date', label: 'Fecha', type: 'date' },
          { key: 'product', label: 'Producto', type: 'text' },
          { key: 'kind', label: 'Tipo', type: 'text' },
          { key: 'quantity', label: 'Unidades', type: 'qty' },
          { key: 'unitPrice', label: 'Precio bruto unitario', type: 'money' },
          { key: 'discount', label: 'Descuento', type: 'pct' },
          { key: 'gross', label: 'Bruto tras descuento', type: 'money' },
          { key: 'netBase', label: 'Base imponible', type: 'money' },
          { key: 'vat', label: 'IVA', type: 'money' },
          { key: 'cost', label: 'Coste estimado', type: 'money' },
          { key: 'margin', label: 'Margen bruto estimado', type: 'money' },
          { key: 'marginPct', label: 'Margen bruto', type: 'pct' },
          { key: 'linked', label: 'Vinculada a receta', type: 'text' },
          { key: 'source', label: 'Origen', type: 'text' },
          { key: 'externalId', label: 'Id externo', type: 'text' },
        ],
        rows: [...records].sort((a, b) => a.date.localeCompare(b.date)).map((r) => {
          const a = computeSaleAmounts(r);
          return {
            date: r.date, product: r.productName,
            kind: r.kind === 'sale' ? 'Venta' : 'Devolución',
            quantity: a.signedQuantity, unitPrice: r.unitPriceGross, discount: r.discountPct,
            gross: a.gross, netBase: a.netBase, vat: a.vatAmount,
            cost: a.estimatedCost, margin: a.grossMargin, marginPct: a.grossMarginPct,
            linked: r.recipeId ? 'Sí' : 'No (pendiente)', source: r.source, externalId: r.externalId,
          };
        }),
        totals: {
          date: null, product: 'TOTAL', kind: null, quantity: totals.netUnits,
          unitPrice: totals.averagePriceGross, discount: null,
          gross: totals.grossRevenue, netBase: totals.netBase, vat: totals.vatAmount,
          cost: totals.estimatedCost, margin: totals.grossMargin, marginPct: totals.grossMarginPct,
          linked: null, source: null, externalId: null,
        },
      });
    }

    if (reportType === 'evolution') {
      const summary = await this.summary(ctx, params);
      if (!summary.ok) return summary;
      const t = summary.value.totals;
      return ok({
        ...base, title: 'Evolución de ingresos',
        columns: [
          { key: 'period', label: 'Periodo', type: 'text' },
          { key: 'records', label: 'Registros', type: 'int' },
          { key: 'netUnits', label: 'Unidades netas', type: 'qty' },
          { key: 'gross', label: 'Facturación bruta', type: 'money' },
          { key: 'netBase', label: 'Base imponible', type: 'money' },
          { key: 'vat', label: 'IVA', type: 'money' },
          { key: 'averagePrice', label: 'Precio medio bruto', type: 'money' },
          { key: 'cost', label: 'Coste estimado', type: 'money' },
          { key: 'margin', label: 'Margen bruto estimado', type: 'money' },
          { key: 'marginPct', label: 'Margen bruto', type: 'pct' },
          { key: 'unlinked', label: 'Sin vincular', type: 'int' },
        ],
        rows: summary.value.evolution.map((b) => ({
          period: b.period, records: String(b.records), netUnits: b.netUnits,
          gross: b.grossRevenue, netBase: b.netBase, vat: b.vatAmount,
          averagePrice: b.averagePriceGross, cost: b.estimatedCost,
          margin: b.grossMargin, marginPct: b.grossMarginPct, unlinked: String(b.unlinkedRecords),
        })),
        totals: {
          period: 'TOTAL', records: String(t.records), netUnits: t.netUnits,
          gross: t.grossRevenue, netBase: t.netBase, vat: t.vatAmount,
          averagePrice: t.averagePriceGross, cost: t.estimatedCost,
          margin: t.grossMargin, marginPct: t.grossMarginPct, unlinked: String(t.unlinkedRecords),
        },
      });
    }

    const productsResult = await this.products(ctx, params);
    if (!productsResult.ok) return productsResult;
    const { products, classifications, totals } = productsResult.value;
    const productRow = (p: ProductProfitability) => ({
      product: p.productName, linked: p.pendingLink ? 'No (pendiente)' : 'Sí',
      netUnits: p.netUnits, gross: p.grossRevenue, netBase: p.netBase, vat: p.vatAmount,
      averagePrice: p.averagePriceGross, cost: p.estimatedCost, margin: p.grossMargin,
      marginPct: p.grossMarginPct, marginPerUnit: p.marginPerUnit,
      contribution: p.contributionPct, revenueShare: p.revenueSharePct,
    });
    const productColumns: Report['columns'] = [
      { key: 'product', label: 'Producto', type: 'text' },
      { key: 'linked', label: 'Vinculado a receta', type: 'text' },
      { key: 'netUnits', label: 'Unidades netas', type: 'qty' },
      { key: 'gross', label: 'Facturación bruta', type: 'money' },
      { key: 'netBase', label: 'Base imponible', type: 'money' },
      { key: 'vat', label: 'IVA', type: 'money' },
      { key: 'averagePrice', label: 'Precio medio bruto', type: 'money' },
      { key: 'cost', label: 'Coste estimado', type: 'money' },
      { key: 'margin', label: 'Margen bruto estimado', type: 'money' },
      { key: 'marginPct', label: 'Margen bruto', type: 'pct' },
      { key: 'marginPerUnit', label: 'Margen por unidad', type: 'money' },
      { key: 'contribution', label: 'Contribución al margen', type: 'pct' },
      { key: 'revenueShare', label: 'Peso en ingresos', type: 'pct' },
    ];
    const productTotals = {
      product: 'TOTAL', linked: null, netUnits: totals.netUnits, gross: totals.grossRevenue,
      netBase: totals.netBase, vat: totals.vatAmount, averagePrice: totals.averagePriceGross,
      cost: totals.estimatedCost, margin: totals.grossMargin, marginPct: totals.grossMarginPct,
      marginPerUnit: null, contribution: null, revenueShare: null,
    };

    if (reportType === 'products') {
      return ok({
        ...base, title: 'Rentabilidad por plato/producto',
        columns: productColumns, rows: products.map(productRow), totals: productTotals,
      });
    }
    if (reportType === 'contribution') {
      const sorted = [...products]
        .filter((p) => p.grossMargin !== null)
        .sort((a, b) => dec(b.grossMargin as string).cmp(a.grossMargin as string));
      return ok({
        ...base, title: 'Contribución al margen bruto',
        columns: productColumns, rows: sorted.map(productRow), totals: productTotals,
      });
    }
    // low-performance: unión de menor rendimiento, muchas ventas poco margen y poco volumen.
    const reasons = new Map<string, string[]>();
    const addReason = (entries: ProductClassificationEntry[], reason: string) => {
      for (const e of entries) reasons.set(e.key, [...(reasons.get(e.key) ?? []), reason]);
    };
    addReason(classifications.lowestPerformance, 'Menor margen bruto del periodo');
    addReason(classifications.highVolumeLowMargin, 'Muchas ventas y margen bajo');
    addReason(classifications.lowVolume, 'Poco volumen');
    return ok({
      ...base, title: 'Bajo rendimiento',
      columns: [{ key: 'reason', label: 'Motivo', type: 'text' }, ...productColumns],
      rows: products
        .filter((p) => reasons.has(p.key))
        .map((p) => ({ reason: (reasons.get(p.key) as string[]).join('; '), ...productRow(p) })),
      totals: null,
    });
  }
}

// ───── Clasificaciones deterministas ─────

const CLASSIFICATION_RULES: Record<string, string> = {
  bestSellers: 'Top 5 por unidades netas (solo productos con unidades netas > 0); empate por base imponible.',
  mostProfitablePerUnit: 'Top 5 por margen bruto por unidad (solo con coste y unidades netas > 0).',
  highestContribution: 'Top 5 por margen bruto total del periodo (solo con coste).',
  lowestPerformance: '5 productos con menor margen bruto total (solo con coste); los negativos van primero.',
  highVolumeLowMargin: 'Unidades netas >= mediana de unidades y margen % < mediana de margen % (solo con coste); ordenado por unidades.',
  lowVolume: 'Unidades netas en el tercil inferior del periodo (<= valor del tercio bajo); requiere al menos 3 productos con ventas.',
};

function classifyProducts(products: ProductProfitability[]): SalesProducts['classifications'] {
  const entry = (p: ProductProfitability): ProductClassificationEntry => ({
    key: p.key, recipeId: p.recipeId, productName: p.productName,
    netUnits: p.netUnits, netBase: p.netBase, grossMargin: p.grossMargin,
    grossMarginPct: p.grossMarginPct, marginPerUnit: p.marginPerUnit,
  });
  const byName = (a: ProductProfitability, b: ProductProfitability) =>
    a.productName.localeCompare(b.productName, 'es');
  const sold = products.filter((p) => dec(p.netUnits).gt(0));
  const costed = products.filter((p) => p.grossMargin !== null);
  const costedSold = sold.filter((p) => p.marginPerUnit !== null);

  const bestSellers = [...sold]
    .sort((a, b) => dec(b.netUnits).cmp(a.netUnits) || dec(b.netBase).cmp(a.netBase) || byName(a, b))
    .slice(0, 5).map(entry);
  const mostProfitablePerUnit = [...costedSold]
    .sort((a, b) => dec(b.marginPerUnit as string).cmp(a.marginPerUnit as string) || byName(a, b))
    .slice(0, 5).map(entry);
  const highestContribution = [...costed]
    .sort((a, b) => dec(b.grossMargin as string).cmp(a.grossMargin as string) || byName(a, b))
    .slice(0, 5).map(entry);
  const lowestPerformance = [...costed]
    .sort((a, b) => dec(a.grossMargin as string).cmp(b.grossMargin as string) || byName(a, b))
    .slice(0, 5).map(entry);

  const medianUnits = median(sold.map((p) => dec(p.netUnits)));
  const medianMarginPct = median(
    costedSold.filter((p) => p.grossMarginPct !== null).map((p) => dec(p.grossMarginPct as string)),
  );
  const highVolumeLowMargin = medianUnits === null || medianMarginPct === null ? []
    : costedSold
      .filter((p) => dec(p.netUnits).gte(medianUnits)
        && p.grossMarginPct !== null && dec(p.grossMarginPct).lt(medianMarginPct))
      .sort((a, b) => dec(b.netUnits).cmp(a.netUnits) || byName(a, b))
      .slice(0, 10).map(entry);

  let lowVolume: ProductClassificationEntry[] = [];
  if (sold.length >= 3) {
    const sortedUnits = sold.map((p) => dec(p.netUnits)).sort((a, b) => a.cmp(b));
    const threshold = sortedUnits[Math.floor((sortedUnits.length - 1) / 3)] as Decimal;
    lowVolume = sold
      .filter((p) => dec(p.netUnits).lte(threshold))
      .sort((a, b) => dec(a.netUnits).cmp(b.netUnits) || byName(a, b))
      .slice(0, 10).map(entry);
  }

  return {
    bestSellers, mostProfitablePerUnit, highestContribution,
    lowestPerformance, highVolumeLowMargin, lowVolume,
  };
}

// ───── Utilidades de importación ─────

function decodeBase64(s: string): Uint8Array | null {
  const clean = s.replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) return null;
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

const COLUMN_ALIASES: Record<string, string[]> = {
  date: ['fecha', 'date', 'dia'],
  product: ['producto', 'product', 'nombre', 'articulo', 'concepto'],
  quantity: ['unidades', 'cantidad', 'quantity', 'uds', 'qty'],
  price: ['precio', 'precio unitario', 'precio bruto', 'unit price', 'price', 'pvp'],
  vat: ['iva', 'vat', 'iva pct', 'tipo iva'],
  discount: ['descuento pct', 'descuento', 'discount', 'dto', 'dto pct'],
  kind: ['tipo', 'kind', 'operacion'],
  externalId: ['id externo', 'external id', 'id', 'referencia', 'ticket'],
  recipe: ['receta', 'recipe', 'plato'],
};

/** Cabecera → índices de columna. null si falta alguna obligatoria. */
function mapImportColumns(headers: string[]): Record<string, number> | null {
  const normalized = headers.map((h) => normalizeProductName(h.replace(/_/g, ' ')));
  const columns: Record<string, number> = {};
  for (const [key, aliases] of Object.entries(COLUMN_ALIASES)) {
    const idx = normalized.findIndex((h) => aliases.includes(h));
    if (idx >= 0) columns[key] = idx;
  }
  for (const required of ['date', 'product', 'quantity', 'price']) {
    if (columns[required] === undefined) return null;
  }
  return columns;
}
