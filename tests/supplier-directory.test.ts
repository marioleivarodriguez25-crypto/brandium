import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { MemoryRepository } from '../demo/memoryRepository.ts';
import { SupplierDirectoryService } from '../src/services/supplierDirectoryService.ts';
import { SupplierDirectoryAdmin } from '../src/supplier-directory/admin.ts';
import { LocationsService } from '../src/services/locationsService.ts';
import { PrivacyService, EXPORT_CSV_SECTIONS } from '../src/services/privacyService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { AuthService } from '../src/services/authService.ts';
import { AuditService } from '../src/services/auditService.ts';
import { ManagedBackupService } from '../src/services/backupService.ts';
import { createApp } from '../src/server/http.ts';
import { requiredPermission } from '../src/server/permissions.ts';
import { PLANS } from '../src/shared/billing.ts';
import { SPANISH_PROVINCES } from '../src/shared/supplierDirectory.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';

/**
 * Directorio de proveedores (Descubrir): solo fichas verified con permiso,
 * vista pública recortada, destacado vigente solo dentro de su categoría,
 * añadir idempotente sin fusionar, propuestas por empresa y aislamiento.
 * Datos de prueba ficticios; en producción el directorio nace vacío.
 */

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? '')}`);
  return r.value;
}

const owner: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'owner' };
const manager: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'manager' };
const employee: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'employee' };
const asTenant = <T>(ctx: TenantContext, fn: () => Promise<T>): Promise<T> => runWithTenant(ctx, fn);
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => asTenant(owner, fn);

const NOW = new Date('2026-12-22T09:00:00.000Z'); // 10:00 en Madrid
const now = () => NOW;

async function setup() {
  const repo = new SqliteRepository(':memory:');
  const admin = new SupplierDirectoryAdmin({ store: repo, now });
  const directory = new SupplierDirectoryService({ store: repo, suppliers: repo, now });
  const mk = async (
    name: string, categories: string[], provinces: string[], extra: object = {},
  ) => {
    const e = await admin.create({
      name, categories: categories as never, provinces: provinces as never,
      description: `Ficha de prueba de ${name}`, phone: '600 000 999',
      email: 'prueba@ejemplo.example', ...extra,
    });
    await admin.verify(e.id, {
      consentAt: '2026-12-20T10:00:00.000Z',
      consentNote: 'PERMISO-SECRETO-DE-PRUEBA',
    });
    return e;
  };
  // Destacado vigente pero alfabéticamente último: prueba el orden.
  const featured = await mk('Zeta Carnes Ejemplo', ['carne', 'congelados'], ['14', '23'], {
    taxId: 'B-SECRETO-INTERNO', minOrderAmount: '120',
    deliveryDays: ['mon', 'wed'], deliveryWindow: '06:00–10:00',
  });
  await admin.feature(featured.id, '2026-12-01', '2026-12-31');
  const expired = await mk('Alfa Carnes Ejemplo', ['carne'], ['14']);
  await admin.feature(expired.id, '2026-01-01', '2026-01-31'); // caducado
  const jaenOnly = await mk('Carnes de Jaén Ejemplo', ['carne'], ['23']);
  const fish = await mk('Lonja Ejemplo', ['pescado'], ['14', '23']);
  const pending = await admin.create({
    name: 'Pendiente Ejemplo', categories: ['carne'] as never, provinces: ['14'] as never,
  });
  const suspended = await mk('Suspendido Ejemplo', ['carne'], ['14']);
  await admin.suspend(suspended.id);
  return { repo, admin, directory, featured, expired, jaenOnly, fish, pending, suspended };
}

test('entitlement supplierDirectory incluido y disponible en 49/79/99; permisos y provincias', () => {
  assert.equal(SCHEMA_VERSION, 19);
  assert.deepEqual(
    [PLANS.esencial, PLANS.profesional, PLANS.grupo]
      .map((p) => [p.monthlyPriceCents, p.entitlements.supplierDirectory.included,
        p.entitlements.supplierDirectory.available]),
    [[4900, true, true], [7900, true, true], [9900, true, true]],
  );
  assert.equal(requiredPermission('GET', '/api/supplier-directory'), 'business:read');
  assert.equal(requiredPermission('GET', '/api/supplier-directory/some-id'), 'business:read');
  assert.equal(requiredPermission('POST', '/api/supplier-directory/some-id/add'), 'business:write');
  assert.equal(requiredPermission('GET', '/api/supplier-directory/suggestions'), 'business:read');
  assert.equal(requiredPermission('POST', '/api/supplier-directory/suggestions'), 'business:write');
  assert.equal(SPANISH_PROVINCES.length, 52);
  assert.equal(new Set(SPANISH_PROVINCES.map((p) => p.code)).size, 52);
  assert.equal(SPANISH_PROVINCES.find((p) => p.code === '14')?.name, 'Córdoba');
});

test('listar: solo verified, filtros provincia/categoría/q y destacado ordenado', async () => {
  const c = await setup();
  await asOwner(async () => {
    // Córdoba + carne: destacado vigente primero; caducado no destaca;
    // Jaén, pending y suspended no salen.
    const cordobaMeat = must(await c.directory.list(owner, { province: '14', category: 'carne' }));
    assert.deepEqual(cordobaMeat.entries.map((e) => e.name),
      ['Zeta Carnes Ejemplo', 'Alfa Carnes Ejemplo']);
    assert.equal(cordobaMeat.entries[0]?.featured, true);
    assert.equal(cordobaMeat.entries[1]?.featured, false, 'destacado caducado no destaca');

    // Sin categoría el destacado NO salta por encima: orden alfabético.
    const cordobaAll = must(await c.directory.list(owner, { province: '14' }));
    assert.deepEqual(cordobaAll.entries.map((e) => e.name),
      ['Alfa Carnes Ejemplo', 'Lonja Ejemplo', 'Zeta Carnes Ejemplo']);

    // Ficha con varias provincias/categorías aparece en cada una.
    const jaen = must(await c.directory.list(owner, { province: '23', category: 'carne' }));
    assert.deepEqual(jaen.entries.map((e) => e.name).sort(),
      ['Carnes de Jaén Ejemplo', 'Zeta Carnes Ejemplo']);
    const frozen = must(await c.directory.list(owner, { category: 'congelados' }));
    assert.deepEqual(frozen.entries.map((e) => e.name), ['Zeta Carnes Ejemplo']);

    // Buscador sin acentos y por provincia.
    assert.equal(must(await c.directory.list(owner, { q: 'zeta' })).entries.length, 1);
    assert.ok(must(await c.directory.list(owner, { q: 'cordoba' })).entries.length >= 3);

    // Filtros inválidos: 400, no lista vacía silenciosa.
    for (const bad of [{ province: '99' }, { category: 'queso' }, { q: 'x'.repeat(81) }]) {
      const r = await c.directory.list(owner, bad);
      assert.ok(!r.ok && r.status === 400, JSON.stringify(bad));
    }

    // Detalle pending/suspended: 404 como si no existieran.
    for (const id of [c.pending.id, c.suspended.id, randomUUID()]) {
      const r = await c.directory.detail(owner, id);
      assert.ok(!r.ok && r.status === 404);
    }
  });
  c.repo.close();
});

test('vista pública recortada: tax_id, consentimiento y verified_by nunca salen', async () => {
  const c = await setup();
  await asOwner(async () => {
    const detail = must(await c.directory.detail(owner, c.featured.id));
    const json = JSON.stringify(detail);
    assert.ok(!json.includes('B-SECRETO-INTERNO'));
    assert.ok(!json.includes('PERMISO-SECRETO-DE-PRUEBA'));
    for (const key of ['taxId', 'consentAt', 'consentNote', 'verifiedAt', 'verifiedBy', 'status']) {
      assert.ok(!(key in detail), `la vista pública no lleva ${key}`);
    }
    assert.equal(detail.minOrderAmount, '120');
    assert.equal(detail.isExample, false);
  });
  c.repo.close();
});

test('añadir: copia con origen, idempotente, sin taxId y alreadyAdded por empresa', async () => {
  const c = await setup();
  const other: TenantContext = { tenantId: randomUUID(), userId: null, role: 'owner' };
  await asOwner(async () => {
    const first = must(await c.directory.add(manager, c.featured.id));
    assert.equal(first.created, true);
    assert.equal(first.supplier.directoryEntryId, c.featured.id);
    assert.equal(first.supplier.taxId, null, 'el CIF interno no se copia');
    assert.match(first.supplier.notes, /Añadido desde Descubrir/);
    assert.match(first.supplier.notes, /Córdoba/);

    const second = must(await c.directory.add(owner, c.featured.id));
    assert.equal(second.created, false);
    assert.equal(second.supplier.id, first.supplier.id, 'segundo toque no duplica');
    assert.equal((await c.repo.listSuppliers()).length, 1);

    const list = must(await c.directory.list(owner, { province: '14', category: 'carne' }));
    assert.equal(list.entries.find((e) => e.id === c.featured.id)?.alreadyAdded, true);
    assert.equal(list.entries.find((e) => e.id === c.expired.id)?.alreadyAdded, false);
  });
  // Otra empresa: no ve la copia ni sabe que la primera añadió la ficha.
  await asTenant(other, async () => {
    assert.equal((await c.repo.listSuppliers()).length, 0);
    const list = must(await c.directory.list(other, { province: '14', category: 'carne' }));
    assert.equal(list.entries.find((e) => e.id === c.featured.id)?.alreadyAdded, false);
    const own = must(await c.directory.add(other, c.featured.id));
    assert.equal(own.created, true);
    assert.equal((await c.repo.listSuppliers()).length, 1);
  });
  c.repo.close();
});

test('choque con proveedor manual del mismo nombre: 409 sin duplicar ni fusionar', async () => {
  const c = await setup();
  await asOwner(async () => {
    await c.repo.createSupplier({
      id: randomUUID(), name: 'Alfa Carnes Ejemplo', taxId: 'B12345678',
      contactName: 'Manual', phone: null, email: null, address: null,
      notes: 'El de siempre', active: true, directoryEntryId: null,
      createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
    });
    const r = await c.directory.add(owner, c.expired.id);
    assert.ok(!r.ok && r.status === 409);
    assert.equal(r.code, 'supplier_name_conflict');
    const mine = await c.repo.listSuppliers();
    assert.equal(mine.length, 1, 'no duplica');
    assert.equal(mine[0]?.notes, 'El de siempre', 'no fusiona datos en silencio');
    assert.equal(mine[0]?.directoryEntryId, null);
  });
  c.repo.close();
});

test('permisos: employee lee pero no añade ni propone; manager sí', async () => {
  const c = await setup();
  await asOwner(async () => {
    assert.ok(must(await c.directory.list(employee, {})).entries.length > 0);
    assert.ok(must(await c.directory.detail(employee, c.featured.id)));
    const add = await c.directory.add(employee, c.featured.id);
    assert.ok(!add.ok && add.status === 403);
    const suggest = await c.directory.createSuggestion(employee, {
      name: 'Nuevo Ejemplo', category: 'carne', provinceCode: '14',
    });
    assert.ok(!suggest.ok && suggest.status === 403);
    assert.equal((await c.repo.listSuppliers()).length, 0);
  });
  c.repo.close();
});

test('propuestas: validación, estado pending y aislamiento entre empresas', async () => {
  const c = await setup();
  const other: TenantContext = { tenantId: randomUUID(), userId: null, role: 'owner' };
  await asOwner(async () => {
    for (const bad of [
      { name: '', category: 'carne', provinceCode: '14' },
      { name: 'X', category: 'queso', provinceCode: '14' },
      { name: 'X', category: 'carne', provinceCode: '99' },
      { name: 'X', category: 'carne', provinceCode: '14', contact: 'x'.repeat(201) },
    ]) {
      const r = await c.directory.createSuggestion(manager, bad);
      assert.ok(!r.ok && r.status === 400, JSON.stringify(bad));
    }
    const created = must(await c.directory.createSuggestion(manager, {
      name: 'Proveedor Que Falta', category: 'bebidas', provinceCode: '14',
      contact: '600 111 222', notes: 'Reparte en el centro',
    }));
    assert.equal(created.status, 'pending', 'no se publica sola');
    assert.ok(!('tenantId' in created));
    assert.equal(must(await c.directory.listSuggestions(employee)).suggestions.length, 1);
    // No aparece en Descubrir por proponerla.
    assert.equal(must(await c.directory.list(owner, { q: 'Que Falta' })).entries.length, 0);
  });
  await asTenant(other, async () => {
    assert.equal(must(await c.directory.listSuggestions(other)).suggestions.length, 0,
      'otra empresa no ve las propuestas');
  });
  // Administración interna revisa y cambia el estado.
  const all = await c.admin.listSuggestions();
  assert.equal(all.length, 1);
  await c.admin.setSuggestionStatus(all[0]!.id, 'reviewing');
  await asOwner(async () => {
    assert.equal(must(await c.directory.listSuggestions(owner)).suggestions[0]?.status, 'reviewing');
  });
  await assert.rejects(() => c.admin.setSuggestionStatus(all[0]!.id, 'publicada'));
  c.repo.close();
});

test('administración: pending no se lista, verificar exige permiso, retirar oculta', async () => {
  const repo = new SqliteRepository(':memory:');
  const admin = new SupplierDirectoryAdmin({ store: repo, now });
  const directory = new SupplierDirectoryService({ store: repo, suppliers: repo, now });
  const entry = await admin.create({
    name: 'Alta Ejemplo', categories: ['limpieza'] as never, provinces: ['41'] as never,
  });
  assert.equal(entry.status, 'pending');
  assert.equal(entry.isExample, false);
  await asOwner(async () => {
    assert.equal(must(await directory.list(owner, {})).entries.length, 0);
  });
  await assert.rejects(
    () => admin.verify(entry.id, { consentAt: '', consentNote: '' }), /permiso/i);
  await assert.rejects(
    () => admin.verify(entry.id, { consentAt: 'no-es-fecha', consentNote: 'x' }), /permiso/i);
  await admin.verify(entry.id, {
    consentAt: '2026-12-22T09:00:00.000Z', consentNote: 'Confirmó por teléfono',
  });
  await asOwner(async () => {
    assert.equal(must(await directory.list(owner, {})).entries.length, 1);
  });
  await assert.rejects(() => admin.feature(entry.id, '2027-02-01', '2027-01-01'));
  await admin.retire(entry.id);
  await asOwner(async () => {
    assert.equal(must(await directory.list(owner, {})).entries.length, 0);
  });
  // La BD también lo impone: verified sin consentimiento y is_example.
  const raw = await repo.getDirectoryEntryAdmin(entry.id);
  await assert.rejects(
    () => repo.updateDirectoryEntryAdmin({ ...raw!, status: 'verified', consentAt: null, consentNote: null }),
    /CHECK|constraint/i);
  await assert.rejects(
    () => repo.createDirectoryEntryAdmin({
      ...raw!, id: randomUUID(), slug: 'ejemplo-prohibido', isExample: true,
    }),
    /CHECK|constraint/i);
  repo.close();
});

test('provincia del local: se guarda validada y solo owner/admin la cambia', async () => {
  const c = await setup();
  const locations = new LocationsService({
    store: c.repo, sales: c.repo, repo: c.repo, deposits: c.repo, now,
  });
  await asOwner(async () => {
    const primary = must(await locations.list(owner)).locations[0]!;
    assert.equal(primary.provinceCode ?? null, null, 'sin adivinar desde la dirección');
    const updated = must(await locations.update(owner, primary.id, { provinceCode: '14' }));
    assert.equal(updated.provinceCode, '14');
    const bad = await locations.update(owner, primary.id, { provinceCode: '99' });
    assert.ok(!bad.ok && bad.status === 400);
    for (const ctx of [manager, employee]) {
      const denied = await locations.update(ctx, primary.id, { provinceCode: '28' });
      assert.ok(!denied.ok && denied.status === 403, `${ctx.role} no guarda provincia`);
    }
    assert.equal(must(await locations.list(owner)).locations[0]?.provinceCode, '14');
    const cleared = must(await locations.update(owner, primary.id, { provinceCode: null }));
    assert.equal(cleared.provinceCode, null);
  });
  c.repo.close();
});

test('exportación RGPD incluye las propuestas propias y excluye el directorio global', async () => {
  const c = await setup();
  await asOwner(async () => {
    must(await c.directory.createSuggestion(owner, {
      name: 'Para Exportar', category: 'pescado', provinceCode: '11',
    }));
    const privacy = new PrivacyService({
      store: c.repo, privacy: c.repo, repo: c.repo,
      settings: new SettingsService(c.repo), supplierDirectory: c.repo, now,
    });
    const data = must(await privacy.exportData(owner));
    const suggestions = data.supplierDirectorySuggestions as Array<{ name: string }>;
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0]?.name, 'Para Exportar');
    assert.equal(EXPORT_CSV_SECTIONS['supplier-directory-suggestions'], 'supplierDirectorySuggestions');
    const manifest = data.manifest as { excluded: string[] };
    assert.ok(manifest.excluded.some((x) => /directorio global/.test(x)));
    assert.ok(!JSON.stringify(data).includes('PERMISO-SECRETO-DE-PRUEBA'));
  });
  c.repo.close();
});

test('memoria/demo: fichas ficticias is_example, pending invisible y añadir idempotente', async () => {
  const repo = new MemoryRepository();
  const directory = new SupplierDirectoryService({ store: repo, suppliers: repo, now });
  await asOwner(async () => {
    const all = must(await directory.list(owner, {}));
    assert.ok(all.entries.length >= 5);
    assert.ok(all.entries.every((e) => e.isExample), 'demo solo con ejemplos marcados');
    assert.ok(!all.entries.some((e) => /Pendiente/.test(e.name)), 'pending no se lista');
    const madrid = must(await directory.list(owner, { province: '28' }));
    assert.ok(madrid.entries.length >= 2);
    const first = must(await directory.add(owner, madrid.entries[0]!.id));
    const second = must(await directory.add(owner, madrid.entries[0]!.id));
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.supplier.id, first.supplier.id);
  });
});

// ───────── API HTTP con sesión: owner añade, employee solo lee ─────────

let server: Server;
let apiRepo: SqliteRepository;
let base = '';
let entryId = '';

before(async () => {
  apiRepo = new SqliteRepository(':memory:');
  const admin = new SupplierDirectoryAdmin({ store: apiRepo, now });
  const e = await admin.create({
    name: 'API Ejemplo', categories: ['carne'] as never, provinces: ['14'] as never,
    taxId: 'B-SECRETO-API',
  });
  await admin.verify(e.id, {
    consentAt: '2026-12-20T10:00:00.000Z', consentNote: 'PERMISO-SECRETO-API',
  });
  entryId = e.id;
  const auth = new AuthService({
    store: apiRepo, now,
    hash: async (p) => `fast:${p}`, verify: async (p, h) => h === `fast:${p}`,
  });
  const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  server = createApp(new KitchenService({ repo: apiRepo }), webRoot,
    new PurchasingService({ repo: apiRepo }), undefined, undefined, undefined, {
      auth,
      settings: new SettingsService(apiRepo),
      audit: new AuditService(apiRepo),
      backup: new ManagedBackupService(apiRepo),
      supplierDirectory: new SupplierDirectoryService({ store: apiRepo, suppliers: apiRepo, now }),
    });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); apiRepo.close(); });

async function call(method: string, path: string, body?: unknown, cookie = '') {
  const csrf = /(?:^|;\s*)brandium_csrf=([^;]+)/.exec(cookie)?.[1] ?? '';
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? JSON.parse(text) : null,
    cookie: res.headers.getSetCookie().map((c) => c.split(';')[0]!).join('; '),
  };
}

test('API: sin sesión 401; owner lista/añade idempotente; employee lee y no añade', async () => {
  assert.equal((await call('GET', '/api/supplier-directory')).status, 401);
  const setupRes = await call('POST', '/api/auth/setup',
    { name: 'Ana', email: 'ana@directorio.example', password: 'Clave-segura-2026' });
  assert.equal(setupRes.status, 201);
  const ownerCookie = setupRes.cookie;

  const list = await call('GET', '/api/supplier-directory?province=14&category=carne', undefined, ownerCookie);
  assert.equal(list.status, 200);
  assert.equal(list.json.entries.length, 1);
  assert.ok(!JSON.stringify(list.json).includes('SECRETO'), 'campos internos fuera de la API');

  const add1 = await call('POST', `/api/supplier-directory/${entryId}/add`, {}, ownerCookie);
  assert.equal(add1.status, 201);
  assert.equal(add1.json.created, true);
  const add2 = await call('POST', `/api/supplier-directory/${entryId}/add`, {}, ownerCookie);
  assert.equal(add2.status, 200);
  assert.equal(add2.json.created, false);
  assert.equal(add2.json.supplier.id, add1.json.supplier.id);

  const created = await call('POST', '/api/users',
    { name: 'Leo', email: 'leo@directorio.example', password: 'Clave-segura-2026', role: 'viewer' },
    ownerCookie);
  assert.equal(created.status, 201);
  const login = await call('POST', '/api/auth/login',
    { email: 'leo@directorio.example', password: 'Clave-segura-2026' });
  assert.equal(login.status, 200);
  const leo = login.cookie;
  assert.equal((await call('GET', '/api/supplier-directory', undefined, leo)).status, 200);
  assert.equal((await call('POST', `/api/supplier-directory/${entryId}/add`, {}, leo)).status, 403);
  assert.equal((await call('POST', '/api/supplier-directory/suggestions',
    { name: 'X', category: 'carne', provinceCode: '14' }, leo)).status, 403);
  assert.equal((await call('GET', '/api/supplier-directory/suggestions', undefined, leo)).status, 200);
});
