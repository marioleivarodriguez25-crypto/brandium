import type { Report, ReportId } from '../services/reportsService.ts';

/**
 * Persistencia de informes programados.
 * Implementaciones: PostgreSQL (migraciones 0010 + 0014 local, RLS + FORCE),
 * SQLite (v12 + v16 local, aislamiento por tenant_id en consultas) y
 * memoria (demo). Todas las operaciones usan la empresa activa del contexto
 * validado, nunca un tenant elegido por el cliente. `locationId` null =
 * todos los locales; con local, FK compuesta (tenant_id, location_id) en
 * PostgreSQL: nunca el local de otra empresa.
 */

export const SCHEDULE_FREQUENCIES = ['daily', 'weekly', 'monthly'] as const;
export type ScheduleFrequency = (typeof SCHEDULE_FREQUENCIES)[number];
export const SCHEDULE_FORMATS = ['csv', 'pdf'] as const;
export type ScheduleFormat = (typeof SCHEDULE_FORMATS)[number];
export type RunStatus = 'generated' | 'sent' | 'email_unavailable' | 'failed';
export type DeliveryStatus = 'not_requested' | 'sent' | 'unavailable' | 'failed';

export interface ReportScheduleRecord {
  id: string;
  tenantId: string;
  reportId: ReportId;
  format: ScheduleFormat;
  frequency: ScheduleFrequency;
  /** Día de la semana 1=lunes..7=domingo (solo weekly); null en el resto. */
  dayOfWeek: number | null;
  /** Día del mes 1..28 (solo monthly; 28 evita meses cortos); null en el resto. */
  dayOfMonth: number | null;
  /** Hora local HH:MM en la zona horaria de la programación. */
  timeOfDay: string;
  timezone: string;
  recipients: string[];
  /** Local del informe; null = todos los locales. */
  locationId: string | null;
  active: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReportRunRecord {
  id: string;
  tenantId: string;
  scheduleId: string | null;
  reportId: ReportId;
  format: ScheduleFormat;
  status: RunStatus;
  deliveryStatus: DeliveryStatus;
  recipients: string[];
  /** Local con el que se generó; null = todos los locales. */
  locationId: string | null;
  /** Nombre del local al generar (foto: sobrevive a renombres/desactivación). */
  locationName: string | null;
  /** Vencimiento que originó la ejecución (idempotencia: un run por vencimiento). */
  scheduledFor: string;
  generatedAt: string;
  /** Snapshot completo del informe generado con los datos reales de ese momento. */
  report: Report | null;
  errorMessage: string | null;
  createdAt: string;
}

export interface ScheduledReportsStore {
  createSchedule(r: ReportScheduleRecord): Promise<void>;
  listSchedules(): Promise<ReportScheduleRecord[]>;
  getSchedule(id: string): Promise<ReportScheduleRecord | null>;
  updateSchedule(r: ReportScheduleRecord): Promise<boolean>;
  deleteSchedule(id: string): Promise<boolean>;
  createRun(r: ReportRunRecord): Promise<void>;
  listRuns(limit?: number): Promise<ReportRunRecord[]>;
  getRun(id: string): Promise<ReportRunRecord | null>;
  /** Solo ids de empresas activas con algún vencimiento debido (temporizador). */
  listDueTenantIds(nowIso: string): Promise<string[]>;
}
