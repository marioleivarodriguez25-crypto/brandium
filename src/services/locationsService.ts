import { randomUUID } from 'node:crypto';
import type { Repository } from '../data/repository.ts';
import type { DepositsStore } from '../deposits/store.ts';
import { ensurePrimaryLocation } from '../locations/resolve.ts';
import type { LocationRecord, LocationsStore } from '../locations/store.ts';
import type { SalesStore } from '../sales/store.ts';
import { Decimal } from '../shared/engine/decimal.ts';
import { purchaseLineAmounts, purchaseTotals } from '../shared/engine/purchasing.ts';
import { computeSaleAmounts } from '../shared/sales.ts';
import { hasPermission, type TenantContext } from '../shared/tenancy.ts';
import type { FieldErrors } from '../shared/types.ts';
import { isRecord } from '../shared/validation.ts';
import { isProvinceCode, type ProvinceCode } from '../shared/supplierDirectory.ts';
import { isValidDate } from '../shared/validationPurchasing.ts';
import { fail, ok, type ServiceResult } from './result.ts';

/**
 * Multilocal: locales de una empresa y comparativa por periodo.
 *
 * - Ingredientes, recetas y proveedores son compartidos; ventas, compras,
 *   movimientos, finanzas y fianzas llevan location_id.
 * - Permisos: lectura business:read; crear/editar/desactivar settings:write
 *   (owner/admin). El manager y el employee consultan.
 * - Límite de plan: solo con BILLING_ENFORCE (callback assertCanAddLocation);
 *   cuentan los locales ACTIVOS. Sin enforce no se bloquea (demo/beta).
 * - Comparativa: solo datos reales asignados a cada local, sin repartos.
 *   Registros sin local (anteriores o importados sin indicar) cuentan en el
 *   principal. El coste/margen/Food Cost salen solo de ventas con coste
 *   enlazado (snapshot); las ventas sin coste se cuentan y se avisan, nunca
 *   se inventa su coste. Fianzas: inmovilizado activo actual (no del periodo).
 */

export interface LocationsDeps {
  store: LocationsStore;
  sales: SalesStore;
  repo: Repository;
  deposits: DepositsStore;
  /** Límite de locales activos del plan (solo bloquea con BILLING_ENFORCE). */
  assertCanAddLocation?: (tenantId: string, activeCount: number) => Promise<ServiceResult<{ ok: true }>>;
  now?: () => Date;
  newId?: () => string;
}

export interface LocationComparisonRow {
  location: LocationRecord;
  sales: {
    records: number;
    gross: string;
    netBase: string;
    vatAmount: string;
    costedRecords: number;
    uncostedRecords: number;
    uncostedGross: string;
    /** Base solo de ventas con coste: denominador de margen y Food Cost. */
    costedNetBase: string;
    estimatedCost: string | null;
    grossMarginEstimated: string | null;
    foodCostPct: string | null;
  };
  purchases: { receivedCount: number; receivedNet: string; receivedTotal: string };
  finance: { income: string; expenses: string; result: string };
  deposits: { activeCount: number; immobilized: string };
  notes: string[];
}

export interface LocationComparison {
  period: { from: string; to: string };
  rows: LocationComparisonRow[];
  notes: string[];
}

const NAME_MAX = 120;
const ADDRESS_MAX = 240;

export class LocationsService {
  private readonly d: LocationsDeps;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: LocationsDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  private sorted(rows: LocationRecord[]): LocationRecord[] {
    return [...rows].sort((a, b) =>
      Number(b.isPrimary) - Number(a.isPrimary)
      || Number(b.active) - Number(a.active)
      || a.name.localeCompare(b.name, 'es')
      || a.createdAt.localeCompare(b.createdAt));
  }

  async list(ctx: TenantContext): Promise<ServiceResult<{ locations: LocationRecord[] }>> {
    if (!hasPermission(ctx.role, 'business:read')) return fail(403, 'Tu rol no permite consultar los locales');
    await ensurePrimaryLocation(this.d.store, ctx.tenantId, { now: this.now, newId: this.newId });
    return ok({ locations: this.sorted(await this.d.store.listLocations()) });
  }

  private requireManage(ctx: TenantContext): ServiceResult<never> | null {
    return hasPermission(ctx.role, 'settings:write')
      ? null
      : fail(403, 'Solo el propietario o un administrador puede gestionar los locales');
  }

  private parseFields(raw: unknown, partial: boolean): ServiceResult<{ name?: string; address?: string | null; provinceCode?: ProvinceCode | null; active?: boolean; isPrimary?: boolean }> {
    if (!isRecord(raw)) return fail(400, 'Datos no válidos');
    const errors: FieldErrors = {};
    const out: { name?: string; address?: string | null; provinceCode?: ProvinceCode | null; active?: boolean; isPrimary?: boolean } = {};
    if (!partial || raw.name !== undefined) {
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      if (!name) errors.name = 'Escribe el nombre del local';
      else if (name.length > NAME_MAX) errors.name = `El nombre no puede pasar de ${NAME_MAX} caracteres`;
      else out.name = name;
    }
    if (raw.address !== undefined) {
      if (raw.address === null || raw.address === '') out.address = null;
      else if (typeof raw.address !== 'string' || raw.address.trim().length > ADDRESS_MAX) {
        errors.address = `La dirección no puede pasar de ${ADDRESS_MAX} caracteres`;
      } else out.address = raw.address.trim();
    }
    if (raw.provinceCode !== undefined) {
      if (raw.provinceCode === null || raw.provinceCode === '') out.provinceCode = null;
      else if (isProvinceCode(raw.provinceCode)) out.provinceCode = raw.provinceCode;
      else errors.provinceCode = 'La provincia no es válida';
    }
    if (raw.active !== undefined) {
      if (typeof raw.active !== 'boolean') errors.active = 'El estado no es válido';
      else out.active = raw.active;
    }
    if (raw.isPrimary !== undefined) {
      if (typeof raw.isPrimary !== 'boolean') errors.isPrimary = 'Valor no válido';
      else out.isPrimary = raw.isPrimary;
    }
    if (Object.keys(errors).length > 0) return fail(400, 'Revisa los campos marcados', { errors });
    return ok(out);
  }

  private async checkLimit(ctx: TenantContext, activeCount: number): Promise<ServiceResult<null>> {
    if (!this.d.assertCanAddLocation) return ok(null);
    const r = await this.d.assertCanAddLocation(ctx.tenantId, activeCount);
    return r.ok ? ok(null) : r;
  }

  async create(ctx: TenantContext, raw: unknown): Promise<ServiceResult<LocationRecord>> {
    const denied = this.requireManage(ctx);
    if (denied) return denied;
    const v = this.parseFields(raw, false);
    if (!v.ok) return v;
    const primary = await ensurePrimaryLocation(this.d.store, ctx.tenantId, { now: this.now, newId: this.newId });
    const all = await this.d.store.listLocations();
    const active = v.value.active ?? true;
    if (active) {
      const limit = await this.checkLimit(ctx, all.filter((l) => l.active).length);
      if (!limit.ok) return limit;
    }
    const stamp = this.now().toISOString();
    const record: LocationRecord = {
      id: this.newId(), tenantId: ctx.tenantId, name: v.value.name as string,
      address: v.value.address ?? null, provinceCode: v.value.provinceCode ?? null,
      isPrimary: false, active,
      createdAt: stamp, updatedAt: stamp,
    };
    await this.d.store.createLocation(record);
    if (v.value.isPrimary && active) {
      await this.d.store.updateLocation({ ...primary, isPrimary: false, updatedAt: stamp });
      record.isPrimary = true;
      await this.d.store.updateLocation(record);
    }
    return ok(record);
  }

  async update(ctx: TenantContext, id: string, raw: unknown): Promise<ServiceResult<LocationRecord>> {
    const denied = this.requireManage(ctx);
    if (denied) return denied;
    const v = this.parseFields(raw, true);
    if (!v.ok) return v;
    await ensurePrimaryLocation(this.d.store, ctx.tenantId, { now: this.now, newId: this.newId });
    const all = await this.d.store.listLocations();
    const existing = all.find((l) => l.id === id);
    if (!existing) return fail(404, 'El local no existe');
    const next: LocationRecord = {
      ...existing,
      ...(v.value.name !== undefined ? { name: v.value.name } : {}),
      ...(v.value.address !== undefined ? { address: v.value.address } : {}),
      ...(v.value.provinceCode !== undefined ? { provinceCode: v.value.provinceCode } : {}),
      ...(v.value.active !== undefined ? { active: v.value.active } : {}),
      updatedAt: this.now().toISOString(),
    };
    if (!next.active && existing.isPrimary && v.value.isPrimary !== true) {
      // Desactivar el principal dejaría registros nuevos sin destino.
      if (existing.active) return fail(409, 'El local principal no se puede desactivar: marca otro como principal antes');
    }
    if (!next.active && existing.active && all.filter((l) => l.active).length <= 1) {
      return fail(409, 'La empresa debe conservar al menos un local activo');
    }
    if (next.active && !existing.active) {
      const limit = await this.checkLimit(ctx, all.filter((l) => l.active).length);
      if (!limit.ok) return limit;
    }
    const makePrimary = v.value.isPrimary === true && !existing.isPrimary;
    if (makePrimary && !next.active) return fail(409, 'Un local desactivado no puede ser el principal');
    if (v.value.isPrimary === false && existing.isPrimary) {
      return fail(409, 'Marca otro local como principal para sustituir al actual');
    }
    if (makePrimary) {
      const old = all.find((l) => l.isPrimary && l.id !== id);
      if (old) await this.d.store.updateLocation({ ...old, isPrimary: false, updatedAt: next.updatedAt });
      next.isPrimary = true;
    }
    if (!(await this.d.store.updateLocation(next))) return fail(404, 'El local no existe');
    return ok(next);
  }

  async comparison(
    ctx: TenantContext,
    params: { from?: string; to?: string } = {},
  ): Promise<ServiceResult<LocationComparison>> {
    if (!hasPermission(ctx.role, 'business:read')) return fail(403, 'Tu rol no permite consultar los locales');
    const today = this.now().toISOString().slice(0, 10);
    const from = params.from ?? `${today.slice(0, 7)}-01`;
    const to = params.to ?? today;
    if (!isValidDate(from) || !isValidDate(to)) return fail(400, 'Las fechas del periodo no son válidas (YYYY-MM-DD)');
    if (from > to) return fail(400, 'La fecha inicial es posterior a la final');

    const primary = await ensurePrimaryLocation(this.d.store, ctx.tenantId, { now: this.now, newId: this.newId });
    const locations = this.sorted(await this.d.store.listLocations());
    const known = new Set(locations.map((l) => l.id));
    const bucket = (locationId: string | null | undefined): string =>
      locationId && known.has(locationId) ? locationId : primary.id;

    const [sales, purchases, entries, deposits] = await Promise.all([
      this.d.sales.listSales({ from, to }),
      this.d.repo.listPurchases(),
      this.d.repo.listFinanceEntries(),
      this.d.deposits.listDeposits(),
    ]);

    const rows: LocationComparisonRow[] = locations.map((location) => {
      const mine = sales.filter((s) => bucket(s.locationId) === location.id);
      let gross = Decimal.ZERO, netBase = Decimal.ZERO, vat = Decimal.ZERO;
      let costedNetBase = Decimal.ZERO, cost = Decimal.ZERO, uncostedGross = Decimal.ZERO;
      let costed = 0, uncosted = 0;
      for (const s of mine) {
        const a = computeSaleAmounts(s);
        gross = gross.add(a.gross); netBase = netBase.add(a.netBase); vat = vat.add(a.vatAmount);
        if (a.estimatedCost === null) { uncosted += 1; uncostedGross = uncostedGross.add(a.gross); }
        else { costed += 1; costedNetBase = costedNetBase.add(a.netBase); cost = cost.add(a.estimatedCost); }
      }
      const received = purchases.filter((p) =>
        p.status === 'received' && p.date >= from && p.date <= to && bucket(p.locationId) === location.id);
      let recNet = Decimal.ZERO, recTotal = Decimal.ZERO;
      for (const p of received) {
        const t = purchaseTotals(p.lines.map((l) => purchaseLineAmounts({
          quantity: Decimal.parse(l.quantity), unitPrice: Decimal.parse(l.unitPrice),
          discountPct: Decimal.parse(l.discountPct), vatPct: Decimal.parse(l.vatPct),
        })));
        recNet = recNet.add(t.net); recTotal = recTotal.add(t.total);
      }
      const fin = entries.filter((e) => e.date >= from && e.date <= to && bucket(e.locationId) === location.id);
      const income = Decimal.sum(fin.filter((e) => e.kind === 'income').map((e) => Decimal.parse(e.net)));
      const expenses = Decimal.sum(fin.filter((e) => e.kind === 'expense').map((e) => Decimal.parse(e.net)));
      const activeDeposits = deposits.filter((d) => d.status === 'active' && bucket(d.locationId) === location.id);
      const notes: string[] = [];
      if (uncosted > 0) {
        notes.push(`${uncosted} venta(s) sin coste enlazado (${uncostedGross.toString()} € brutos): cuentan en facturación, no en coste, margen ni Food Cost.`);
      }
      if (!location.active) notes.push('Local desactivado: se muestra su histórico, no admite registros nuevos.');
      return {
        location,
        sales: {
          records: mine.length, gross: gross.toString(), netBase: netBase.toString(), vatAmount: vat.toString(),
          costedRecords: costed, uncostedRecords: uncosted, uncostedGross: uncostedGross.toString(),
          costedNetBase: costedNetBase.toString(),
          estimatedCost: costed > 0 ? cost.toString() : null,
          grossMarginEstimated: costed > 0 ? costedNetBase.sub(cost).toString() : null,
          foodCostPct: costed > 0 && !costedNetBase.isZero()
            ? cost.div(costedNetBase).mul(100).toString() : null,
        },
        purchases: { receivedCount: received.length, receivedNet: recNet.toString(), receivedTotal: recTotal.toString() },
        finance: { income: income.toString(), expenses: expenses.toString(), result: income.sub(expenses).toString() },
        deposits: {
          activeCount: activeDeposits.length,
          immobilized: Decimal.sum(activeDeposits.map((d) => Decimal.parse(d.amount))).toString(),
        },
        notes,
      };
    });

    return ok({
      period: { from, to },
      rows,
      notes: [
        'Solo datos reales asignados a cada local, sin repartos entre locales.',
        'Los registros sin local indicado cuentan en el local principal.',
        'El margen es bruto estimado (base de ventas con coste − materia prima estimada), nunca beneficio neto.',
        'Las fianzas son el inmovilizado activo actual, no un flujo del periodo.',
      ],
    });
  }
}
