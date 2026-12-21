import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteRepository } from '../src/data/sqlite.ts';
import type { AccountsStore } from '../src/data/accountsStore.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { DepositsService } from '../src/services/depositsService.ts';
import { ExperienceService } from '../src/services/experienceService.ts';
import {
  NotificationsWorker, notificationsIntervalFromEnv,
  DEFAULT_NOTIFICATIONS_INTERVAL_MS, type NotificationsLog,
} from '../src/services/notificationsWorker.ts';
import { MemoryRepository } from '../demo/memoryRepository.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { currentTenantId, runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';

/**
 * Notificaciones con worker en segundo plano: la pasada del servidor genera
 * los avisos de hechos reales (stock por local, fianzas) de cada empresa
 * activa en su contexto, sin consultar la pantalla y sin duplicados entre
 * pasadas, concurrencia ni instancias.
 */

const NOW = new Date('2026-12-21T08:00:00.000Z');
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333'; // suspendida
function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error}`);
  return r.value;
}
const inTenant = <T>(fn: () => Promise<T>, tenantId = DEFAULT_TENANT_ID) =>
  runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);
const owner = (tenantId = DEFAULT_TENANT_ID): TenantContext =>
  ({ tenantId, userId: null, role: 'owner' });

function setup(storeOverride?: (repo: SqliteRepository) => AccountsStore) {
  const repo = new SqliteRepository(':memory:');
  const now = () => NOW;
  const kitchen = new KitchenService({ repo, now });
  const purchasing = new PurchasingService({ repo, locations: repo, now });
  const finance = new FinanceService({ repo, now });
  const deposits = new DepositsService({ store: repo, locations: repo, now });
  const experience = new ExperienceService({
    store: storeOverride ? storeOverride(repo) : repo,
    settings: new SettingsService(repo, now), kitchen, purchasing, finance, deposits, now,
  });
  const logs: Array<{ level: string; event: string; fields: Record<string, unknown> }> = [];
  const log: NotificationsLog = (level, event, fields) => logs.push({ level, event, fields });
  const worker = new NotificationsWorker({
    intervalMs: DEFAULT_NOTIFICATIONS_INTERVAL_MS, log,
    runPass: () => experience.syncNotificationsAllTenants(),
  });
  return { repo, kitchen, deposits, experience, worker, logs };
}

async function seedFacts(c: ReturnType<typeof setup>): Promise<void> {
  const stamp = NOW.toISOString();
  await c.repo.createTenant({
    id: TENANT_B, name: 'Bar Dos', legalName: null, status: 'active', config: {},
    createdAt: stamp, updatedAt: stamp,
  });
  await c.repo.createTenant({
    id: TENANT_C, name: 'Bar Cerrado', legalName: null, status: 'suspended', config: {},
    createdAt: stamp, updatedAt: stamp,
  });
  // Empresa A: stock agotado en su local + fianza por vencer + fianza vencida.
  await inTenant(async () => {
    must(await c.kitchen.createIngredient({
      name: 'Tomate', category: 'verdura', purchasePrice: '2', purchaseQuantity: '1',
      purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0', stock: '0', minStock: '2',
    }));
    must(await c.deposits.create(owner(), {
      concept: 'rent', counterparty: 'Arrendador', amount: '1800',
      deliveredAt: '2026-01-15', dueAt: '2026-12-28', notes: '',
    }));
    must(await c.deposits.create(owner(), {
      concept: 'utility', counterparty: 'Luz', amount: '300',
      deliveredAt: '2026-01-15', dueAt: '2026-12-01', notes: '',
    }));
  });
  // Empresa B: su propio stock agotado. Empresa C (suspendida): también, pero
  // el worker no debe tocarla.
  for (const [tenantId, name] of [[TENANT_B, 'Lechuga'], [TENANT_C, 'Pepino']] as const) {
    await inTenant(async () => {
      must(await c.kitchen.createIngredient({
        name, category: 'verdura', purchasePrice: '1', purchaseQuantity: '1',
        purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0', stock: '0', minStock: '1',
      }));
    }, tenantId);
  }
}

test('la pasada genera sin consultar la pantalla: stock por local y fianzas, por empresa', async () => {
  const c = setup();
  await seedFacts(c);
  // Nadie ha listado notificaciones: nacen solo de la pasada del worker.
  const pass = await c.worker.runOnce();
  assert.deepEqual(
    { tenants: pass.tenants, created: pass.created, failed: pass.failed, skipped: pass.skipped },
    { tenants: 2, created: 4, failed: 0, skipped: false },
  );
  // Lectura directa del store (sin sincronizar): ya estaban creadas.
  const a = await inTenant(() => c.repo.listNotifications(50));
  assert.equal(a.length, 3);
  assert.ok(a.some((n) => n.kind === 'inventory' && /Tomate/.test(n.title)));
  assert.ok(a.some((n) => /Fianza próxima a vencer/.test(n.title)));
  assert.ok(a.some((n) => /Fianza vencida/.test(n.title)));
  assert.ok(a.every((n) => n.tenantId === DEFAULT_TENANT_ID));
  const b = await inTenant(() => c.repo.listNotifications(50), TENANT_B);
  assert.equal(b.length, 1);
  assert.match(b[0]!.title, /Lechuga/);
  assert.equal(b[0]!.tenantId, TENANT_B);
  // La empresa suspendida no se sincroniza.
  const suspended = await inTenant(() => c.repo.listNotifications(50), TENANT_C);
  assert.equal(suspended.length, 0);
  assert.deepEqual(
    [...await c.repo.listActiveTenantIds()].sort(), [DEFAULT_TENANT_ID, TENANT_B].sort());
  // Log estructurado de la pasada, sin datos de empresa ni secretos.
  assert.equal(c.logs.length, 1);
  assert.equal(c.logs[0]!.event, 'notifications_worker_pass');
  assert.deepEqual(
    [c.logs[0]!.fields.tenants, c.logs[0]!.fields.created, c.logs[0]!.fields.failed],
    [2, 4, 0],
  );
  c.repo.close();
});

test('segunda pasada y consulta en pantalla no duplican; la pantalla sigue igual', async () => {
  const c = setup();
  await seedFacts(c);
  await c.worker.runOnce();
  const second = await c.worker.runOnce();
  assert.equal(second.created, 0);
  const list = await inTenant(() => c.experience.listNotifications(owner()));
  assert.equal(list.notifications.length, 3);
  assert.equal(list.unread, 3);
  const third = await c.worker.runOnce();
  assert.equal(third.created, 0);
  assert.equal((await inTenant(() => c.repo.listNotifications(50))).length, 3);
  c.repo.close();
});

test('pasadas concurrentes de varias instancias no duplican (dedupe en BD)', async () => {
  const c = setup();
  await seedFacts(c);
  const other = new NotificationsWorker({
    intervalMs: DEFAULT_NOTIFICATIONS_INTERVAL_MS, log: () => undefined,
    runPass: () => c.experience.syncNotificationsAllTenants(),
  });
  const [p1, p2] = await Promise.all([c.worker.runOnce(), other.runOnce()]);
  assert.equal(p1.created + p2.created, 4, 'entre las dos instancias solo se crea una vez cada aviso');
  assert.equal((await inTenant(() => c.repo.listNotifications(50))).length, 3);
  assert.equal((await inTenant(() => c.repo.listNotifications(50), TENANT_B)).length, 1);
  c.repo.close();
});

test('si una empresa falla, las demás se sincronizan y el fallo se cuenta', async () => {
  const c = setup((repo) => new Proxy(repo, {
    get(target, prop) {
      if (prop === 'createNotification') {
        return async (n: Parameters<AccountsStore['createNotification']>[0]) => {
          if (currentTenantId() === TENANT_B) throw new Error('fallo simulado');
          return target.createNotification(n);
        };
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as AccountsStore);
  await seedFacts(c);
  const errors: string[] = [];
  const r = await c.experience.syncNotificationsAllTenants((tenantId) => errors.push(tenantId));
  assert.deepEqual(r, { tenants: 2, created: 3, failed: 1 });
  assert.deepEqual(errors, [TENANT_B]);
  assert.equal((await inTenant(() => c.repo.listNotifications(50))).length, 3);
  c.repo.close();
});

test('intervalo configurable y seguro: defecto 5 min, 0 apaga, inválido impide arrancar', () => {
  assert.equal(notificationsIntervalFromEnv({}), DEFAULT_NOTIFICATIONS_INTERVAL_MS);
  assert.equal(notificationsIntervalFromEnv({ BRANDIUM_NOTIFICATIONS_INTERVAL_MS: '60000' }), 60_000);
  assert.equal(notificationsIntervalFromEnv({ BRANDIUM_NOTIFICATIONS_INTERVAL_MS: '0' }), 0);
  for (const bad of ['-1', '999', 'abc', '1.5', String(25 * 60 * 60 * 1000)]) {
    assert.throws(
      () => notificationsIntervalFromEnv({ BRANDIUM_NOTIFICATIONS_INTERVAL_MS: bad }),
      /BRANDIUM_NOTIFICATIONS_INTERVAL_MS/,
    );
  }
});

test('temporizador: primera pasada al arrancar, repite, no se solapa y para limpio', async () => {
  let passes = 0;
  const worker = new NotificationsWorker({
    intervalMs: 20, log: () => undefined,
    runPass: async () => { passes++; return { tenants: 1, created: 0, failed: 0 }; },
  });
  assert.equal(worker.start(), true);
  assert.equal(worker.start(), false, 'arrancar dos veces no duplica el temporizador');
  // Espera por condición (no por reloj fijo): primera pasada + repeticiones.
  const deadline = Date.now() + 2_000;
  while (passes < 3 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await worker.stop();
  const atStop = passes;
  assert.ok(atStop >= 3, `pasadas ejecutadas: ${atStop}`);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(passes, atStop, 'tras parar no hay más pasadas');

  // Apagado: ni arranca ni programa nada.
  const off = new NotificationsWorker({
    intervalMs: 0, log: () => undefined,
    runPass: async () => { passes++; return { tenants: 0, created: 0, failed: 0 }; },
  });
  assert.equal(off.enabled, false);
  assert.equal(off.start(), false);
  await off.stop();

  // Sin solape dentro del proceso: la segunda llamada se salta.
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = new NotificationsWorker({
    intervalMs: 20, log: () => undefined,
    runPass: async () => { await gate; return { tenants: 1, created: 2, failed: 0 }; },
  });
  const first = slow.runOnce();
  const skipped = await slow.runOnce();
  assert.equal(skipped.skipped, true);
  release();
  assert.equal((await first).created, 2);
  await slow.stop();

  // Un fallo de la pasada no lanza: queda en el log como error.
  const logs: string[] = [];
  const broken = new NotificationsWorker({
    intervalMs: 20,
    log: (_level, event) => logs.push(event),
    runPass: async () => { throw new Error('BD caída'); },
  });
  const failedPass = await broken.runOnce();
  assert.equal(failedPass.failed, 1);
  assert.deepEqual(logs, ['notifications_worker_error']);
  await broken.stop();
});

test('demo en memoria: listActiveTenantIds equivalente (el worker no corre en la demo)', async () => {
  const repo = new MemoryRepository();
  const stamp = NOW.toISOString();
  await repo.createTenant({
    id: TENANT_B, name: 'Bar Dos', legalName: null, status: 'active', config: {},
    createdAt: stamp, updatedAt: stamp,
  });
  await repo.createTenant({
    id: TENANT_C, name: 'Bar Cerrado', legalName: null, status: 'suspended', config: {},
    createdAt: stamp, updatedAt: stamp,
  });
  // La demo ya trae la empresa histórica activa; la suspendida queda fuera.
  assert.deepEqual(
    [...await repo.listActiveTenantIds()].sort(), [DEFAULT_TENANT_ID, TENANT_B].sort());
});
