import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { ReportsService } from '../src/services/reportsService.ts';
import { ScheduledReportsService, nextRunAfter } from '../src/services/scheduledReportsService.ts';
import { reportToPdf } from '../src/services/reportPdf.ts';
import { UnconfiguredMailer, type MailMessage, type MailProvider } from '../src/services/mailer.ts';
import { PLANS } from '../src/shared/billing.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error}`);
  return r.value;
}

const owner: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'owner' };
const employee: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'employee' };
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(owner, fn);

function setup(mailer?: MailProvider) {
  const repo = new SqliteRepository(':memory:');
  let clock = new Date('2026-12-21T07:00:00.000Z'); // lunes 08:00 en Madrid
  const now = () => clock;
  const kitchen = new KitchenService({ repo, now });
  const purchasing = new PurchasingService({ repo, now });
  const finance = new FinanceService({ repo, now });
  const reports = new ReportsService({ kitchen, purchasing, finance, now });
  const scheduled = new ScheduledReportsService({ store: repo, reports, mailer, now });
  return { repo, kitchen, finance, reports, scheduled, setClock: (d: Date) => { clock = d; } };
}

test('entitlement: informes programados disponibles en Profesional y Grupo, no en Esencial', () => {
  assert.equal(SCHEMA_VERSION, 16);
  assert.deepEqual(
    [PLANS.esencial.entitlements.scheduledReports, PLANS.profesional.entitlements.scheduledReports, PLANS.grupo.entitlements.scheduledReports]
      .map((e) => [e.included, e.available]),
    [[false, true], [true, true], [true, true]],
  );
});

test('próximo vencimiento: diario, semanal y mensual en Europe/Madrid', () => {
  const from = new Date('2026-12-21T07:00:00.000Z'); // lunes 08:00 Madrid
  const base = { timeOfDay: '08:00', timezone: 'Europe/Madrid' };
  assert.equal(nextRunAfter({ ...base, frequency: 'daily', dayOfWeek: null, dayOfMonth: null }, from).toISOString(),
    '2026-12-22T07:00:00.000Z');
  assert.equal(nextRunAfter({ ...base, frequency: 'weekly', dayOfWeek: 1, dayOfMonth: null }, from).toISOString(),
    '2026-12-28T07:00:00.000Z');
  assert.equal(nextRunAfter({ ...base, frequency: 'monthly', dayOfWeek: null, dayOfMonth: 1 }, from).toISOString(),
    '2027-01-01T07:00:00.000Z');
  // Verano (UTC+2): las 08:00 de Madrid son las 06:00 UTC.
  assert.equal(nextRunAfter({ ...base, frequency: 'daily', dayOfWeek: null, dayOfMonth: null },
    new Date('2026-07-01T05:00:00.000Z')).toISOString(), '2026-07-01T06:00:00.000Z');
});

test('crear, validar y permisos: employee no gestiona, owner sí', async () => {
  const c = setup();
  await asOwner(async () => {
    const denied = await c.scheduled.create(employee, { reportId: 'costs' });
    assert.ok(!denied.ok && denied.status === 403);
    for (const bad of [
      { reportId: 'nada' }, { reportId: 'costs', format: 'xlsx' },
      { reportId: 'costs', frequency: 'yearly' },
      { reportId: 'costs', frequency: 'monthly', dayOfMonth: 31 },
      { reportId: 'costs', timeOfDay: '25:00' },
      { reportId: 'costs', recipients: 'no-es-un-correo' },
      { reportId: 'costs', timezone: 'Marte/Olympus' },
    ]) {
      const r = await c.scheduled.create(owner, bad);
      assert.ok(!r.ok && r.status === 400, JSON.stringify(bad));
    }
    const sc = must(await c.scheduled.create(owner, {
      reportId: 'result', format: 'pdf', frequency: 'monthly', dayOfMonth: 1,
      timeOfDay: '08:00', recipients: 'Gestoria@Ejemplo.es, gestoria@ejemplo.es',
    }));
    assert.deepEqual(sc.recipients, ['gestoria@ejemplo.es']);
    assert.equal(sc.nextRunAt, '2027-01-01T07:00:00.000Z');
    const paused = must(await c.scheduled.update(owner, sc.id, { active: false }));
    assert.equal(paused.active, false);
    assert.equal(paused.nextRunAt, null);
  });
});

test('vencimiento: genera con datos reales, historial y descarga CSV/PDF', async () => {
  const c = setup(new UnconfiguredMailer({ log: () => {} }));
  await asOwner(async () => {
    must(await c.kitchen.loadDemoData());
    must(await c.finance.createEntry({
      kind: 'income', date: '2026-11-15', category: 'Ventas en sala', description: '',
      net: '1000', vatPct: '10', paymentMethod: 'card', notes: '',
    }));
    const sc = must(await c.scheduled.create(owner, {
      reportId: 'result', format: 'pdf', frequency: 'monthly', dayOfMonth: 1,
      timeOfDay: '08:00', recipients: 'gestoria@ejemplo.es',
    }));
    // Antes del vencimiento no se genera nada.
    assert.equal(await c.scheduled.runDue(), 0);
    // 1 ene 2027 08:00 Madrid: vencido. Sin proveedor: no se simula el envío.
    c.setClock(new Date('2027-01-01T07:30:00.000Z'));
    assert.equal(await c.scheduled.runDue(), 1);
    assert.equal(await c.scheduled.runDue(), 0, 'sin duplicados al re-consultar');
    const overview = await c.scheduled.overview(owner);
    assert.equal(overview.emailConfigured, false);
    assert.equal(overview.runs.length, 1);
    const run = overview.runs[0]!;
    assert.equal(run.status, 'email_unavailable');
    assert.equal(run.deliveryStatus, 'unavailable');
    assert.match(run.errorMessage ?? '', /no se envió/);
    assert.equal(overview.schedules[0]?.lastRunAt, '2027-01-01T07:00:00.000Z');
    assert.equal(overview.schedules[0]?.nextRunAt, '2027-02-01T07:00:00.000Z');
    // Snapshot real: noviembre con 1000 de ingresos.
    const stored = await c.repo.getRun(run.id);
    const nov = stored?.report?.rows.find((r) => r.month === '2026-11');
    assert.equal(nov?.income, '1000');
    // Descarga PDF real.
    const file = must(await c.scheduled.download(run.id));
    assert.match(file.filename, /\.pdf$/);
    assert.equal(file.data.subarray(0, 5).toString(), '%PDF-');
    assert.ok(file.data.toString('latin1').includes('Resultado mensual'));
    void sc;
  });
});

test('con proveedor real se envía con adjunto; sin destinatarios solo se genera', async () => {
  const sent: MailMessage[] = [];
  const mailer: MailProvider = { name: 'resend', send: async (m) => { sent.push(m); } };
  const c = setup(mailer);
  await asOwner(async () => {
    must(await c.kitchen.loadDemoData());
    const withMail = must(await c.scheduled.create(owner, {
      reportId: 'costs', format: 'csv', frequency: 'weekly', dayOfWeek: 1,
      timeOfDay: '08:00', recipients: ['a@ejemplo.es', 'b@ejemplo.es'],
    }));
    const run = must(await c.scheduled.runNow(owner, withMail.id));
    assert.equal(run.status, 'sent');
    assert.equal(sent.length, 2);
    assert.equal(sent[0]?.attachments?.[0]?.contentType, 'text/csv; charset=utf-8');
    assert.ok(Buffer.from(sent[0]!.attachments![0]!.contentBase64, 'base64').toString('utf8').includes('Plato'));
    const noMail = must(await c.scheduled.create(owner, { reportId: 'inventory', frequency: 'daily', timeOfDay: '09:00' }));
    const run2 = must(await c.scheduled.runNow(owner, noMail.id));
    assert.equal(run2.status, 'generated');
    assert.equal(run2.deliveryStatus, 'not_requested');
    // Eliminar la programación conserva el historial.
    must(await c.scheduled.remove(owner, withMail.id));
    const runs = await c.repo.listRuns();
    assert.equal(runs.length, 2);
    assert.equal(runs.find((r) => r.id === run.id)?.scheduleId, null);
  });
});

test('aislamiento entre empresas en SQLite', async () => {
  const c = setup();
  const tenantB = '00000000-0000-4000-8000-0000000000b1';
  await asOwner(async () => {
    must(await c.scheduled.create(owner, { reportId: 'costs', frequency: 'daily', timeOfDay: '08:00' }));
  });
  await runWithTenant({ tenantId: tenantB, userId: null, role: 'owner' }, async () => {
    // La empresa B no existe en tenants: crear violaría la FK; basta leer vacío.
    assert.deepEqual(await c.repo.listSchedules(), []);
    assert.deepEqual(await c.repo.listRuns(), []);
  });
  await asOwner(async () => {
    assert.equal((await c.repo.listSchedules()).length, 1);
  });
});

test('PDF: documento válido con los datos del informe', async () => {
  const c = setup();
  await asOwner(async () => {
    must(await c.kitchen.loadDemoData());
    const report = must(await c.reports.build('costs'));
    const pdf = reportToPdf(report);
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    assert.ok(pdf.toString('latin1').includes('%%EOF'));
    assert.ok(pdf.toString('latin1').includes('Costes y rentabilidad'));
  });
});
