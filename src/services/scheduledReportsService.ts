import { randomUUID } from 'node:crypto';
import {
  SCHEDULE_FORMATS, SCHEDULE_FREQUENCIES,
  type ReportRunRecord, type ReportScheduleRecord, type ScheduleFormat, type ScheduleFrequency,
  type ScheduledReportsStore,
} from '../reports/store.ts';
import { hasPermission, type TenantContext } from '../shared/tenancy.ts';
import { runWithTenant } from '../tenancy/context.ts';
import { isRecord } from '../shared/validation.ts';
import type { FieldErrors } from '../shared/types.ts';
import { REPORT_CATALOG, REPORT_IDS, reportFilename, type ReportId, type ReportParams, type ReportsService } from './reportsService.ts';
import type { LocationsStore } from '../locations/store.ts';
import { resolveLocationFilter } from '../locations/resolve.ts';
import { reportToCsv } from './reportCsv.ts';
import { reportToPdf } from './reportPdf.ts';
import type { MailProvider } from './mailer.ts';
import { fail, ok, type ServiceResult } from './result.ts';

/**
 * Informes programados: reutiliza los 5 informes existentes.
 *
 * - Al vencimiento se genera el informe con los datos reales de la empresa en
 *   ese momento y queda guardado (snapshot) en el historial para descargar.
 * - Periodos: compras/ingresos-gastos cubren el periodo completo anterior
 *   (ayer / últimos 7 días / mes anterior); resultado mensual, los 6 meses
 *   hasta el mes anterior; costes e inventario, el estado actual.
 * - Correo: solo se envía si hay proveedor real configurado (Resend/Postmark).
 *   Sin proveedor (o en modo desarrollo) no se simula ningún envío: el informe
 *   queda para descargar y el historial lo dice.
 * - Ejecución: al consultar la pantalla y con el temporizador del servidor
 *   (cada minuto, por empresa). Si se perdieron varios vencimientos se genera
 *   solo el más reciente, sin ráfagas.
 * - Local: cada programación guarda un local concreto o todos (null). La
 *   generación usa ese filtro y el historial guarda id y nombre del local.
 *   Si el local se desactiva después, se sigue generando su informe
 *   histórico; un local de otra empresa no se puede programar (400).
 * - Permisos: propietario/admin gestionan; el resto de miembros solo consulta
 *   y descarga. Entitlement: Profesional y Grupo (ver src/shared/billing.ts);
 *   sin bloqueo duro, como el resto de módulos.
 */

export interface ScheduledReportsDeps {
  store: ScheduledReportsStore;
  reports: ReportsService;
  /** Para validar el local programado; si falta, se autodetecta del store. */
  locations?: LocationsStore;
  mailer?: MailProvider | undefined;
  now?: () => Date;
  newId?: () => string;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

interface LocalParts { year: number; month: number; day: number; hour: number; minute: number }

function localParts(date: Date, timezone: string): LocalParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour') % 24, minute: get('minute') };
}

/** Instante UTC de una fecha/hora local en una zona IANA (iteración de offset). */
function zonedToUtc(y: number, m: number, d: number, hh: number, mm: number, timezone: string): Date {
  let guess = Date.UTC(y, m - 1, d, hh, mm);
  for (let i = 0; i < 3; i++) {
    const p = localParts(new Date(guess), timezone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const diff = Date.UTC(y, m - 1, d, hh, mm) - asUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

export interface ScheduleTiming {
  frequency: ScheduleFrequency;
  dayOfWeek: number | null;
  dayOfMonth: number | null;
  timeOfDay: string;
  timezone: string;
}

/** Próximo vencimiento estrictamente posterior a `from`. */
export function nextRunAfter(t: ScheduleTiming, from: Date): Date {
  const [hh, mm] = t.timeOfDay.split(':').map(Number) as [number, number];
  const start = localParts(from, t.timezone);
  for (let add = 0; add < 400; add++) {
    const base = new Date(Date.UTC(start.year, start.month - 1, start.day + add));
    const y = base.getUTCFullYear(); const m = base.getUTCMonth() + 1; const d = base.getUTCDate();
    if (t.frequency === 'weekly') {
      const dow = ((base.getUTCDay() + 6) % 7) + 1; // 1=lunes..7=domingo
      if (dow !== t.dayOfWeek) continue;
    }
    if (t.frequency === 'monthly' && d !== t.dayOfMonth) continue;
    const candidate = zonedToUtc(y, m, d, hh, mm, t.timezone);
    if (candidate.getTime() > from.getTime()) return candidate;
  }
  throw new Error('No se pudo calcular el próximo vencimiento');
}

const ymd = (y: number, m: number, d: number) =>
  `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

function reportParams(schedule: ReportScheduleRecord, scheduledFor: Date): ReportParams {
  const loc = schedule.locationId ? { locationId: schedule.locationId } : {};
  const p = localParts(scheduledFor, schedule.timezone);
  const prevMonth = new Date(Date.UTC(p.year, p.month - 2, 1));
  const prevMonthStr = `${prevMonth.getUTCFullYear()}-${String(prevMonth.getUTCMonth() + 1).padStart(2, '0')}`;
  if (schedule.reportId === 'result') return { month: prevMonthStr, months: 6, ...loc };
  if (schedule.reportId !== 'purchases' && schedule.reportId !== 'movements') return { ...loc };
  if (schedule.frequency === 'monthly') {
    const last = new Date(Date.UTC(prevMonth.getUTCFullYear(), prevMonth.getUTCMonth() + 1, 0)).getUTCDate();
    return { from: `${prevMonthStr}-01`, to: `${prevMonthStr}-${String(last).padStart(2, '0')}`, ...loc };
  }
  const days = schedule.frequency === 'weekly' ? 7 : 1;
  const to = new Date(Date.UTC(p.year, p.month - 1, p.day - 1));
  const from = new Date(Date.UTC(p.year, p.month - 1, p.day - days));
  return {
    from: ymd(from.getUTCFullYear(), from.getUTCMonth() + 1, from.getUTCDate()),
    to: ymd(to.getUTCFullYear(), to.getUTCMonth() + 1, to.getUTCDate()),
    ...loc,
  };
}

export class ScheduledReportsService {
  private readonly d: ScheduledReportsDeps;
  private readonly locations: LocationsStore | undefined;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: ScheduledReportsDeps) {
    this.d = deps;
    this.locations = deps.locations
      ?? (typeof (deps.store as Partial<LocationsStore>).listLocations === 'function'
        ? deps.store as unknown as LocationsStore
        : undefined);
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  private canManage(ctx: TenantContext): boolean {
    return hasPermission(ctx.role, 'settings:write');
  }

  private mailAvailable(): boolean {
    return !!this.d.mailer && this.d.mailer.name !== 'unconfigured' && this.d.mailer.name !== 'dev';
  }

  async overview(ctx: TenantContext) {
    await this.runDue();
    const [schedules, runs, locations] = await Promise.all([
      this.d.store.listSchedules(), this.d.store.listRuns(50),
      this.locations ? this.locations.listLocations() : Promise.resolve([]),
    ]);
    const names = new Map(locations.map((l) => [l.id, l.name]));
    return {
      catalog: REPORT_CATALOG,
      schedules: schedules.map((sc) => ({
        ...sc,
        locationName: sc.locationId ? names.get(sc.locationId) ?? null : null,
      })),
      runs: runs.map(({ report: _report, ...rest }) => rest),
      locations: locations.map((l) => ({ id: l.id, name: l.name, isPrimary: l.isPrimary, active: l.active })),
      canManage: this.canManage(ctx),
      emailConfigured: this.mailAvailable(),
    };
  }

  private async validate(input: Record<string, unknown>, base?: ReportScheduleRecord) {
    const errors: FieldErrors = {};
    const reportId = (input.reportId ?? base?.reportId) as ReportId;
    if (!REPORT_IDS.includes(reportId)) errors.reportId = 'Elige uno de los 5 informes';
    const format = (input.format ?? base?.format ?? 'csv') as ScheduleFormat;
    if (!SCHEDULE_FORMATS.includes(format)) errors.format = 'Formato CSV o PDF';
    const frequency = (input.frequency ?? base?.frequency ?? 'weekly') as ScheduleFrequency;
    if (!SCHEDULE_FREQUENCIES.includes(frequency)) errors.frequency = 'Frecuencia diaria, semanal o mensual';
    let dayOfWeek: number | null = null;
    let dayOfMonth: number | null = null;
    if (frequency === 'weekly') {
      dayOfWeek = Number(input.dayOfWeek ?? base?.dayOfWeek ?? 1);
      if (!Number.isInteger(dayOfWeek) || dayOfWeek < 1 || dayOfWeek > 7) errors.dayOfWeek = 'Día de la semana de lunes a domingo';
    }
    if (frequency === 'monthly') {
      dayOfMonth = Number(input.dayOfMonth ?? base?.dayOfMonth ?? 1);
      if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 28) errors.dayOfMonth = 'Día del mes entre 1 y 28';
    }
    const timeOfDay = String(input.timeOfDay ?? base?.timeOfDay ?? '08:00');
    if (!TIME.test(timeOfDay)) errors.timeOfDay = 'Hora en formato HH:MM';
    const timezone = String(input.timezone ?? base?.timezone ?? 'Europe/Madrid');
    try {
      new Intl.DateTimeFormat('es-ES', { timeZone: timezone });
    } catch {
      errors.timezone = 'Zona horaria no válida';
    }
    let recipients: string[] = base?.recipients ?? [];
    if (input.recipients !== undefined) {
      const raw = Array.isArray(input.recipients)
        ? input.recipients.map(String)
        : String(input.recipients).split(/[,;\s]+/);
      recipients = [...new Set(raw.map((r) => r.trim().toLowerCase()).filter(Boolean))];
      if (recipients.length > 10) errors.recipients = 'Máximo 10 destinatarios';
      else if (recipients.some((r) => !EMAIL.test(r))) errors.recipients = 'Revisa los correos de los destinatarios';
    }
    const active = input.active === undefined ? (base?.active ?? true) : input.active === true;
    // Local: ausente = conservar (o todos al crear); null/'' = todos los
    // locales; un id debe existir en esta empresa (desactivado vale:
    // informe histórico). Nunca el local de otra empresa.
    const rawLocation = 'locationId' in input ? input.locationId : (base?.locationId ?? null);
    const loc = await resolveLocationFilter(this.locations, rawLocation);
    if (!loc.ok) errors.locationId = loc.errors?.locationId ?? 'El local no existe en esta empresa';
    const locationId = loc.ok ? loc.value?.id ?? null : null;
    return { errors, reportId, format, frequency, dayOfWeek, dayOfMonth, timeOfDay, timezone, recipients, active, locationId };
  }

  async create(ctx: TenantContext, input: unknown): Promise<ServiceResult<ReportScheduleRecord>> {
    if (!this.canManage(ctx)) return fail(403, 'Solo el propietario o un administrador programa informes', { code: 'forbidden' });
    if (!isRecord(input)) return fail(400, 'Datos no válidos');
    const v = await this.validate(input);
    if (Object.keys(v.errors).length) return fail(400, 'Revisa los datos', { errors: v.errors });
    const now = this.now();
    const record: ReportScheduleRecord = {
      id: this.newId(), tenantId: ctx.tenantId, reportId: v.reportId, format: v.format,
      frequency: v.frequency, dayOfWeek: v.dayOfWeek, dayOfMonth: v.dayOfMonth,
      timeOfDay: v.timeOfDay, timezone: v.timezone, recipients: v.recipients, locationId: v.locationId, active: v.active,
      lastRunAt: null, nextRunAt: v.active ? nextRunAfter(v, now).toISOString() : null,
      createdBy: ctx.userId, createdAt: now.toISOString(), updatedAt: now.toISOString(),
    };
    await this.d.store.createSchedule(record);
    return ok(record);
  }

  async update(ctx: TenantContext, id: string, input: unknown): Promise<ServiceResult<ReportScheduleRecord>> {
    if (!this.canManage(ctx)) return fail(403, 'Solo el propietario o un administrador programa informes', { code: 'forbidden' });
    if (!isRecord(input)) return fail(400, 'Datos no válidos');
    const current = await this.d.store.getSchedule(id);
    if (!current) return fail(404, 'La programación no existe');
    const v = await this.validate(input, current);
    if (Object.keys(v.errors).length) return fail(400, 'Revisa los datos', { errors: v.errors });
    const now = this.now();
    const updated: ReportScheduleRecord = {
      ...current, reportId: v.reportId, format: v.format, frequency: v.frequency,
      dayOfWeek: v.dayOfWeek, dayOfMonth: v.dayOfMonth, timeOfDay: v.timeOfDay,
      timezone: v.timezone, recipients: v.recipients, locationId: v.locationId, active: v.active,
      nextRunAt: v.active ? nextRunAfter(v, now).toISOString() : null,
      updatedAt: now.toISOString(),
    };
    if (!await this.d.store.updateSchedule(updated)) return fail(404, 'La programación no existe');
    return ok(updated);
  }

  async remove(ctx: TenantContext, id: string): Promise<ServiceResult<{ ok: true }>> {
    if (!this.canManage(ctx)) return fail(403, 'Solo el propietario o un administrador programa informes', { code: 'forbidden' });
    if (!await this.d.store.deleteSchedule(id)) return fail(404, 'La programación no existe');
    return ok({ ok: true });
  }

  /** Genera ahora mismo el informe de una programación (prueba manual). */
  async runNow(ctx: TenantContext, id: string): Promise<ServiceResult<Omit<ReportRunRecord, 'report'>>> {
    if (!this.canManage(ctx)) return fail(403, 'Solo el propietario o un administrador programa informes', { code: 'forbidden' });
    const schedule = await this.d.store.getSchedule(id);
    if (!schedule) return fail(404, 'La programación no existe');
    const run = await this.execute(schedule, this.now());
    const { report: _report, ...rest } = run;
    return ok(rest);
  }

  /** Genera los vencimientos debidos de la empresa activa. Devuelve cuántos. */
  async runDue(): Promise<number> {
    const now = this.now();
    const schedules = await this.d.store.listSchedules();
    let generated = 0;
    for (const schedule of schedules) {
      if (!schedule.active || !schedule.nextRunAt) continue;
      let due = new Date(schedule.nextRunAt);
      if (due.getTime() > now.getTime()) continue;
      // Varios vencimientos perdidos: solo el más reciente, sin ráfagas.
      let guard = 0;
      while (guard++ < 1000) {
        const next = nextRunAfter(schedule, due);
        if (next.getTime() > now.getTime()) break;
        due = next;
      }
      const existing = await this.d.store.listRuns(200);
      if (!existing.some((r) => r.scheduleId === schedule.id && r.scheduledFor === due.toISOString())) {
        await this.execute(schedule, due);
        generated++;
      }
      await this.d.store.updateSchedule({
        ...schedule, lastRunAt: due.toISOString(),
        nextRunAt: nextRunAfter(schedule, now).toISOString(), updatedAt: now.toISOString(),
      });
    }
    return generated;
  }

  /** Temporizador del servidor: genera los vencidos de cada empresa en su contexto. */
  async runDueAllTenants(): Promise<number> {
    const ids = await this.d.store.listDueTenantIds(this.now().toISOString());
    let total = 0;
    for (const tenantId of ids) {
      total += await runWithTenant({ tenantId, userId: null, role: 'owner' }, () => this.runDue());
    }
    return total;
  }

  private async execute(schedule: ReportScheduleRecord, scheduledFor: Date): Promise<ReportRunRecord> {
    const now = this.now();
    const locName = schedule.locationId && this.locations
      ? (await this.locations.getLocation(schedule.locationId))?.name ?? null
      : null;
    const base: ReportRunRecord = {
      id: this.newId(), tenantId: schedule.tenantId, scheduleId: schedule.id,
      reportId: schedule.reportId, format: schedule.format, status: 'generated',
      deliveryStatus: 'not_requested', recipients: schedule.recipients,
      locationId: schedule.locationId, locationName: locName,
      scheduledFor: scheduledFor.toISOString(), generatedAt: now.toISOString(),
      report: null, errorMessage: null, createdAt: now.toISOString(),
    };
    const built = await this.d.reports.build(schedule.reportId, reportParams(schedule, scheduledFor));
    if (!built.ok) {
      const failed = { ...base, status: 'failed' as const, errorMessage: built.error };
      await this.d.store.createRun(failed);
      return failed;
    }
    const run: ReportRunRecord = { ...base, report: built.value, locationName: built.value.locationName ?? locName };
    if (schedule.recipients.length > 0) {
      if (!this.mailAvailable()) {
        run.status = 'email_unavailable';
        run.deliveryStatus = 'unavailable';
        run.errorMessage = 'Sin proveedor de correo configurado: el informe quedó para descargar, no se envió.';
      } else {
        try {
          const file = this.fileFor(run);
          for (const to of schedule.recipients) {
            await this.d.mailer!.send({
              to,
              subject: `Brandium · ${built.value.title} (${built.value.subtitle})`,
              text: `Adjunto tienes el informe «${built.value.title}» (${built.value.subtitle}), `
                + `generado el ${built.value.generatedAt.slice(0, 10)} con los datos de tu empresa en Brandium.\n\n`
                + 'También puedes descargarlo desde Informes → Informes programados.',
              attachments: [{
                filename: file.filename,
                contentBase64: file.data.toString('base64'),
                contentType: file.contentType,
              }],
            });
          }
          run.status = 'sent';
          run.deliveryStatus = 'sent';
        } catch (err) {
          run.deliveryStatus = 'failed';
          run.errorMessage = `El informe se generó pero el correo falló: ${err instanceof Error ? err.message : 'error del proveedor'}`;
        }
      }
    }
    await this.d.store.createRun(run);
    return run;
  }

  fileFor(run: ReportRunRecord): { filename: string; contentType: string; data: Buffer } {
    if (!run.report) throw new Error('La ejecución no tiene informe generado');
    // Snapshot antiguo sin local en el informe: manda el del historial.
    const report = run.report.locationName || !run.locationName
      ? run.report
      : { ...run.report, locationId: run.locationId, locationName: run.locationName };
    const filename = reportFilename(report, run.format);
    if (run.format === 'pdf') {
      return { filename, contentType: 'application/pdf', data: reportToPdf(run.report) };
    }
    return {
      filename,
      contentType: 'text/csv; charset=utf-8',
      data: Buffer.from(reportToCsv(run.report), 'utf8'),
    };
  }

  async download(id: string): Promise<ServiceResult<{ filename: string; contentType: string; data: Buffer }>> {
    const run = await this.d.store.getRun(id);
    if (!run) return fail(404, 'La ejecución no existe');
    if (!run.report) return fail(409, run.errorMessage ?? 'La ejecución no generó informe');
    return ok(this.fileFor(run));
  }
}
