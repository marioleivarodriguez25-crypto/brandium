import { randomUUID } from 'node:crypto';
import {
  DEPOSIT_CONCEPTS, DEPOSIT_STATUSES,
  type DepositConcept, type DepositEvent, type DepositRecord, type DepositStatus, type DepositsStore,
} from '../deposits/store.ts';
import { Decimal } from '../shared/engine/decimal.ts';
import { hasPermission, type TenantContext } from '../shared/tenancy.ts';
import type { FieldErrors } from '../shared/types.ts';
import { isRecord } from '../shared/validation.ts';
import { isValidDate } from '../shared/validationPurchasing.ts';
import { fail, ok, type ServiceResult } from './result.ts';
import type { LocationsStore } from '../locations/store.ts';
import { resolveLocationId } from '../locations/resolve.ts';

/**
 * Fianzas (depósitos/garantías): dinero inmovilizado y recuperable.
 *
 * Reglas financieras:
 * - Una fianza NO es gasto ni ingreso: no toca finance_entries, ni el
 *   resultado mensual, ni el Food Cost. Solo se ve como dinero inmovilizado.
 * - Importes en decimales exactos (texto, redondeo a céntimos al registrar,
 *   como el resto de Finanzas); nunca float.
 * - Al cerrar, la parte no devuelta queda como ajuste explícito y trazable
 *   (retainedAmount + evento de cierre con nota), sin inventar asientos:
 *   si el negocio quiere reflejarla como gasto, lo apunta él en Movimientos.
 * - Permisos: business:write (owner/admin/manager) escribe; employee lee.
 * - Entitlement `deposits`: incluido y disponible en Profesional y Grupo,
 *   no en Esencial (sin bloqueo duro, como el resto de módulos).
 */

/** Ventana de aviso «próxima a vencer»: 30 días. */
export const DEPOSIT_DUE_SOON_DAYS = 30;
const AMOUNT_MAX = '100000000';
const COUNTERPARTY_MAX = 160;
const NOTES_MAX = 500;

export interface DepositView extends DepositRecord {
  /** Dinero aún inmovilizado: amount si activa, '0' si cerrada. */
  immobilizedAmount: string;
  overdue: boolean;
  dueSoon: boolean;
  /** Días hasta el vencimiento (negativo si vencida); null sin fecha prevista. */
  daysToDue: number | null;
}

export interface DepositsOverview {
  deposits: DepositView[];
  summary: {
    /** Total inmovilizado en fianzas activas. */
    activeTotal: string;
    activeCount: number;
    dueSoonCount: number;
    overdueCount: number;
    /** Historial: devuelto y retenido/perdido en fianzas cerradas. */
    returnedTotal: string;
    retainedTotal: string;
    closedCount: number;
  };
  /** Cerradas, de la devolución más reciente a la más antigua. */
  history: DepositView[];
}

interface DepositInput {
  locationId?: unknown;
  concept: DepositConcept;
  counterparty: string;
  amount: string;
  deliveredAt: string;
  dueAt: string | null;
  notes: string;
}

const dayMs = 86_400_000;
const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / dayMs);

function parseAmount(raw: unknown): Decimal | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const d = Decimal.tryParse(raw);
  return d ? d.round(2) : null;
}

function validateInput(input: unknown): { ok: true; value: DepositInput } | { ok: false; errors: FieldErrors } {
  const errors: FieldErrors = {};
  if (!isRecord(input)) return { ok: false, errors: { _: 'Datos no válidos' } };

  const concept = (DEPOSIT_CONCEPTS as readonly string[]).includes(input.concept as string)
    ? input.concept as DepositConcept : null;
  if (!concept) errors.concept = 'Elige el concepto de la fianza';

  const counterparty = typeof input.counterparty === 'string' ? input.counterparty.trim() : '';
  if (counterparty.length > COUNTERPARTY_MAX) errors.counterparty = `La contraparte no puede pasar de ${COUNTERPARTY_MAX} caracteres`;

  const amount = parseAmount(input.amount);
  if (!amount || amount.lte(0)) errors.amount = 'El importe debe ser mayor que 0';
  else if (amount.gt(AMOUNT_MAX)) errors.amount = 'El importe es demasiado grande';

  const deliveredAt = isValidDate(input.deliveredAt) ? input.deliveredAt : '';
  if (!deliveredAt) errors.deliveredAt = 'La fecha de entrega no es válida';

  let dueAt: string | null = null;
  if (input.dueAt !== undefined && input.dueAt !== null && input.dueAt !== '') {
    if (isValidDate(input.dueAt)) dueAt = input.dueAt;
    else errors.dueAt = 'La fecha de vencimiento no es válida';
  }
  if (dueAt && deliveredAt && dueAt < deliveredAt) {
    errors.dueAt = 'El vencimiento no puede ser anterior a la entrega';
  }

  const notes = typeof input.notes === 'string' ? input.notes.trim() : '';
  if (notes.length > NOTES_MAX) errors.notes = `Las notas no pueden pasar de ${NOTES_MAX} caracteres`;

  if (Object.keys(errors).length > 0 || !concept || !amount) return { ok: false, errors };
  return { ok: true, value: { locationId: input.locationId, concept, counterparty, amount: amount.toString(), deliveredAt, dueAt, notes } };
}

export class DepositsService {
  private readonly store: DepositsStore;
  private readonly locations: LocationsStore | undefined;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly timeZone: string;

  constructor(deps: { store: DepositsStore; locations?: LocationsStore; now?: () => Date; newId?: () => string; timeZone?: string }) {
    this.store = deps.store;
    this.locations = deps.locations;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
    this.timeZone = deps.timeZone ?? 'Europe/Madrid';
  }

  /** Hoy (YYYY-MM-DD) en la zona horaria del negocio. */
  today(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: this.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(this.now());
  }

  private view(r: DepositRecord, today: string): DepositView {
    const active = r.status === 'active';
    const daysToDue = active && r.dueAt ? daysBetween(today, r.dueAt) : null;
    return {
      ...r,
      immobilizedAmount: active ? r.amount : '0',
      overdue: daysToDue !== null && daysToDue < 0,
      dueSoon: daysToDue !== null && daysToDue >= 0 && daysToDue <= DEPOSIT_DUE_SOON_DAYS,
      daysToDue,
    };
  }

  async overview(locationId?: string): Promise<DepositsOverview> {
    const today = this.today();
    const all = (await this.store.listDeposits())
      .filter((r) => !locationId || r.locationId === locationId)
      .map((r) => this.view(r, today));
    const active = all.filter((d) => d.status === 'active');
    const closed = all.filter((d) => d.status !== 'active');
    const sum = (rows: DepositView[], f: (d: DepositView) => string) =>
      Decimal.sum(rows.map((d) => Decimal.parse(f(d)))).toString();
    const byDue = (a: DepositView, b: DepositView) =>
      (a.dueAt ?? '9999-12-31').localeCompare(b.dueAt ?? '9999-12-31')
      || a.deliveredAt.localeCompare(b.deliveredAt) || a.createdAt.localeCompare(b.createdAt);
    return {
      deposits: [...active].sort(byDue),
      summary: {
        activeTotal: sum(active, (d) => d.amount),
        activeCount: active.length,
        dueSoonCount: active.filter((d) => d.dueSoon).length,
        overdueCount: active.filter((d) => d.overdue).length,
        returnedTotal: sum(closed, (d) => d.returnedAmount),
        retainedTotal: sum(closed, (d) => d.retainedAmount),
        closedCount: closed.length,
      },
      history: [...closed].sort((a, b) =>
        (b.returnedAt ?? '').localeCompare(a.returnedAt ?? '') || b.updatedAt.localeCompare(a.updatedAt)),
    };
  }

  private requireWrite(ctx: TenantContext): ServiceResult<never> | null {
    return hasPermission(ctx.role, 'business:write')
      ? null
      : fail(403, 'Tu rol en esta empresa no puede gestionar fianzas');
  }

  private event(type: DepositEvent['type'], r: DepositRecord, note: string): DepositEvent {
    return {
      at: this.now().toISOString(), type,
      amount: r.amount,
      returnedAmount: r.status === 'active' ? null : r.returnedAmount,
      retainedAmount: r.status === 'active' ? null : r.retainedAmount,
      status: r.status, note,
    };
  }

  async create(ctx: TenantContext, raw: unknown): Promise<ServiceResult<DepositView>> {
    const denied = this.requireWrite(ctx);
    if (denied) return denied;
    const v = validateInput(raw);
    if (!v.ok) return fail(400, 'Revisa los campos marcados', { errors: v.errors });
    const loc = await resolveLocationId(this.locations, ctx.tenantId, v.value.locationId);
    if (!loc.ok) return loc;
    const { locationId: _rawLoc, ...fields } = v.value;
    const stamp = this.now().toISOString();
    const record: DepositRecord = {
      id: this.newId(), tenantId: ctx.tenantId, locationId: loc.value, ...fields,
      status: 'active', returnedAmount: '0', retainedAmount: '0', returnedAt: null,
      events: [], createdBy: ctx.userId, createdAt: stamp, updatedAt: stamp,
    };
    record.events = [this.event('created', record, 'Fianza registrada')];
    await this.store.createDeposit(record);
    return ok(this.view(record, this.today()));
  }

  async update(ctx: TenantContext, id: string, raw: unknown): Promise<ServiceResult<DepositView>> {
    const denied = this.requireWrite(ctx);
    if (denied) return denied;
    const existing = await this.store.getDeposit(id);
    if (!existing) return fail(404, 'La fianza no existe');
    const v = validateInput(raw);
    if (!v.ok) return fail(400, 'Revisa los campos marcados', { errors: v.errors });
    // Una fianza cerrada no cambia de importe por la puerta de atrás: su
    // ajuste ya quedó registrado. Para corregirla hay que reabrirla.
    if (existing.status !== 'active' && !Decimal.parse(v.value.amount).eq(existing.amount)) {
      return fail(409, 'Esta fianza ya está cerrada: reábrela antes de cambiar su importe');
    }
    const loc = await resolveLocationId(this.locations, ctx.tenantId, v.value.locationId, existing.locationId ?? null);
    if (!loc.ok) return loc;
    const { locationId: _rawLoc, ...fields } = v.value;
    const record: DepositRecord = {
      ...existing, ...fields, locationId: loc.value, updatedAt: this.now().toISOString(),
    };
    record.events = [...existing.events, this.event('updated', record, 'Fianza editada')];
    if (!(await this.store.updateDeposit(record))) return fail(404, 'La fianza no existe');
    return ok(this.view(record, this.today()));
  }

  /**
   * Cierra una fianza activa registrando cuánto se devolvió. El estado se
   * deriva de los importes (total / parcial / retenida) salvo que se pida
   * expresamente «retenida» habiendo devolución parcial. La parte no
   * devuelta queda como ajuste explícito; no se crea ningún apunte.
   */
  async close(ctx: TenantContext, id: string, raw: unknown): Promise<ServiceResult<DepositView>> {
    const denied = this.requireWrite(ctx);
    if (denied) return denied;
    const existing = await this.store.getDeposit(id);
    if (!existing) return fail(404, 'La fianza no existe');
    if (existing.status !== 'active') return fail(409, 'Esta fianza ya está cerrada');
    if (!isRecord(raw)) return fail(400, 'Datos no válidos');

    const errors: FieldErrors = {};
    const amount = Decimal.parse(existing.amount);
    const returned = parseAmount(raw.returnedAmount ?? '0');
    if (!returned || returned.lt(0)) errors.returnedAmount = 'El importe devuelto no es válido';
    else if (returned.gt(amount)) errors.returnedAmount = 'No se puede devolver más de lo entregado';

    const returnedAt = raw.returnedAt === undefined || raw.returnedAt === null || raw.returnedAt === ''
      ? this.today()
      : isValidDate(raw.returnedAt) ? raw.returnedAt : '';
    if (!returnedAt) errors.returnedAt = 'La fecha de devolución no es válida';
    else if (returnedAt < existing.deliveredAt) errors.returnedAt = 'La devolución no puede ser anterior a la entrega';

    const note = typeof raw.note === 'string' ? raw.note.trim() : '';
    if (note.length > NOTES_MAX) errors.note = `La nota no puede pasar de ${NOTES_MAX} caracteres`;
    if (Object.keys(errors).length > 0 || !returned) return fail(400, 'Revisa los campos marcados', { errors });

    const retained = amount.sub(returned);
    let status: DepositStatus;
    if (retained.eq(0)) status = 'returned';
    else if (returned.eq(0)) status = 'retained';
    else status = raw.status === 'retained' ? 'retained' : 'partially_returned';
    if (raw.status !== undefined && !(DEPOSIT_STATUSES as readonly string[]).includes(raw.status as string)) {
      return fail(400, 'Revisa los campos marcados', { errors: { status: 'El estado no es válido' } });
    }

    const record: DepositRecord = {
      ...existing, status,
      returnedAmount: returned.toString(),
      retainedAmount: retained.toString(),
      returnedAt,
      updatedAt: this.now().toISOString(),
    };
    const detail = status === 'returned'
      ? `Devuelta íntegra (${returned.toString()} €)`
      : `Devueltos ${returned.toString()} € de ${amount.toString()} €; ajuste explícito: ${retained.toString()} € no devueltos (no es un apunte de gasto)`;
    record.events = [...existing.events, this.event('closed', record, note ? `${detail}. ${note}` : detail)];
    if (!(await this.store.updateDeposit(record))) return fail(404, 'La fianza no existe');
    return ok(this.view(record, this.today()));
  }

  /** Reabre una fianza cerrada (corrección): vuelve a activa y el ajuste se deshace dejando evento. */
  async reopen(ctx: TenantContext, id: string): Promise<ServiceResult<DepositView>> {
    const denied = this.requireWrite(ctx);
    if (denied) return denied;
    const existing = await this.store.getDeposit(id);
    if (!existing) return fail(404, 'La fianza no existe');
    if (existing.status === 'active') return fail(409, 'Esta fianza ya está activa');
    const record: DepositRecord = {
      ...existing, status: 'active', returnedAmount: '0', retainedAmount: '0',
      returnedAt: null, updatedAt: this.now().toISOString(),
    };
    record.events = [...existing.events, this.event('reopened', record,
      `Reabierta: se deshace el cierre anterior (devueltos ${existing.returnedAmount} €, ajuste ${existing.retainedAmount} €)`)];
    if (!(await this.store.updateDeposit(record))) return fail(404, 'La fianza no existe');
    return ok(this.view(record, this.today()));
  }

  async remove(ctx: TenantContext, id: string): Promise<ServiceResult<null>> {
    const denied = this.requireWrite(ctx);
    if (denied) return denied;
    if (!(await this.store.deleteDeposit(id))) return fail(404, 'La fianza no existe');
    return ok(null);
  }

  /**
   * Hechos reales para notificaciones S5: fianzas activas vencidas o que
   * vencen en 30 días. La deduplicación la hace dedupeKey en Experience.
   */
  async dueAlerts(): Promise<Array<{ id: string; counterparty: string; amount: string; dueAt: string; overdue: boolean; daysToDue: number }>> {
    const today = this.today();
    return (await this.store.listDeposits())
      .filter((r) => r.status === 'active' && r.dueAt !== null)
      .map((r) => ({
        id: r.id, counterparty: r.counterparty, amount: r.amount,
        dueAt: r.dueAt as string, daysToDue: daysBetween(today, r.dueAt as string),
      }))
      .filter((a) => a.daysToDue <= DEPOSIT_DUE_SOON_DAYS)
      .map((a) => ({ ...a, overdue: a.daysToDue < 0 }))
      .sort((a, b) => a.daysToDue - b.daysToDue);
  }
}
