import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { applyPendingRestore, inspectBackup, pendingPath } from '../src/data/restore.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { AuthService } from '../src/services/authService.ts';
import { AuditService } from '../src/services/auditService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { BackupService } from '../src/services/backupService.ts';
import { hashPassword, needsRehash, verifyPassword } from '../src/services/passwords.ts';
import { scryptSync } from 'node:crypto';
import type { ServiceResult } from '../src/services/result.ts';
import { createApp } from '../src/server/http.ts';
import { requiredRole } from '../src/server/permissions.ts';

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? '')}`);
  return r.value;
}
const failed = <T>(r: ServiceResult<T>) => {
  assert.ok(!r.ok, 'se esperaba un error');
  return r as Extract<ServiceResult<T>, { ok: false }>;
};

const PW = 'Clave-segura-2026';
// Hash rápido (no scrypt) para las pruebas de servicio: lo que se prueba es la lógica, no el coste del hash.
const fastHash = async (p: string) => `fast:${p}`;
const fastVerify = async (p: string, h: string) => h === `fast:${p}`;

function setup(now = () => new Date('2026-12-07T10:00:00Z')) {
  const repo = new SqliteRepository(':memory:');
  const auth = new AuthService({ store: repo, now, hash: fastHash, verify: fastVerify });
  return { repo, auth };
}
const owner = { name: 'Ana', email: 'ana@bar.es', password: PW };

// ───────────── Contraseñas ─────────────

test('argon2id: verifica, rechaza y no repite el hash; scrypt heredado sigue verificando', async () => {
  const a = await hashPassword(PW);
  const b = await hashPassword(PW);
  assert.notEqual(a, b);
  assert.ok(a.startsWith('$argon2id$v=19$m=65536,t=3,p=4$'), a);
  assert.ok(await verifyPassword(PW, a));
  assert.ok(!(await verifyPassword(PW + 'x', a)));
  assert.ok(!(await verifyPassword(PW, 'basura')));
  assert.equal(needsRehash(a), false);
  // Hash heredado de las fases anteriores (scrypt): verifica y pide re-hash a Argon2id.
  const salt = Buffer.from('sal-heredada-123');
  const legacy = `scrypt$16384$8$1$${salt.toString('base64')}$${scryptSync(PW.normalize('NFKC'), salt, 32, { N: 16384, r: 8, p: 1 }).toString('base64')}`;
  assert.ok(await verifyPassword(PW, legacy));
  assert.ok(!(await verifyPassword(PW + 'x', legacy)));
  assert.equal(needsRehash(legacy), true);
});

// ───────────── Alta, login y sesiones ─────────────

test('alta del propietario: solo la primera vez y con contraseña válida', async () => {
  const { auth, repo } = setup();
  assert.ok(await auth.setupRequired());
  const bad = failed(await auth.setup({ name: '', email: 'x', password: 'corta' }));
  assert.equal(bad.status, 400);
  assert.ok(bad.errors?.name && bad.errors?.email && bad.errors?.password);
  const r = must(await auth.setup(owner));
  assert.equal(r.user.role, 'owner');
  assert.ok(!('passwordHash' in r.user));
  assert.equal(failed(await auth.setup({ ...owner, email: 'otra@bar.es' })).status, 409);
  assert.ok(!(await auth.setupRequired()));
  repo.close();
});

test('la contraseña no puede contener el correo ni ser trivial', async () => {
  const { auth, repo } = setup();
  assert.ok(failed(await auth.setup({ ...owner, password: 'ana-ana-ana-ana' })).errors?.password);
  assert.ok(failed(await auth.setup({ ...owner, password: 'aaaaaaaaaaaa' })).errors?.password);
  repo.close();
});

test('login: mismo mensaje para usuario inexistente, contraseña errónea y cuenta desactivada', async () => {
  const { auth, repo } = setup();
  const o = must(await auth.setup(owner));
  const staff = must(await auth.createUser({ name: 'Leo', email: 'leo@bar.es', password: PW, role: 'manager' }));
  must(await auth.updateUser(staff.id, { active: false }, o.user.id));
  const msgs = [
    failed(await auth.login({ email: 'nadie@bar.es', password: PW })),
    failed(await auth.login({ email: 'ana@bar.es', password: 'otra-clave-larga' })),
    failed(await auth.login({ email: 'leo@bar.es', password: PW })),
  ];
  for (const m of msgs) {
    assert.equal(m.status, 401);
    assert.equal(m.error, msgs[0]!.error);
  }
  assert.ok(must(await auth.login({ email: 'ANA@bar.es', password: PW })).token.length > 20); // sin distinguir mayúsculas
  repo.close();
});

test('bloqueo tras 5 fallos seguidos y desbloqueo pasada la ventana', async () => {
  let t = new Date('2026-12-07T10:00:00Z').getTime();
  const { auth, repo } = setup(() => new Date(t));
  must(await auth.setup(owner));
  for (let i = 0; i < 5; i++) assert.equal(failed(await auth.login({ email: 'ana@bar.es', password: 'mala-mala-mala' }, '1.1.1.1')).status, 401);
  assert.equal(failed(await auth.login({ email: 'ana@bar.es', password: PW }, '1.1.1.1')).status, 429); // ni con la correcta
  assert.ok((await auth.login({ email: 'ana@bar.es', password: PW }, '2.2.2.2')).ok); // otra IP no queda bloqueada
  t += 16 * 60 * 1000;
  assert.ok((await auth.login({ email: 'ana@bar.es', password: PW }, '1.1.1.1')).ok);
  repo.close();
});

test('sesión: caduca por inactividad, se cierra al desactivar y al cambiar de rol', async () => {
  let t = new Date('2026-12-07T10:00:00Z').getTime();
  const { auth, repo } = setup(() => new Date(t));
  const o = must(await auth.setup(owner));
  assert.ok(await auth.authenticate(o.token));
  assert.equal(await auth.authenticate('token-inventado'), null);
  assert.equal(await auth.authenticate(null), null);
  const staff = must(await auth.createUser({ name: 'Leo', email: 'leo@bar.es', password: PW, role: 'manager' }));
  const s1 = must(await auth.login({ email: 'leo@bar.es', password: PW }));
  assert.ok(await auth.authenticate(s1.token));
  must(await auth.updateUser(staff.id, { role: 'viewer' }, o.user.id));
  assert.equal(await auth.authenticate(s1.token), null, 'el cambio de rol cierra la sesión');
  const s2 = must(await auth.login({ email: 'leo@bar.es', password: PW }));
  must(await auth.updateUser(staff.id, { active: false }, o.user.id));
  assert.equal(await auth.authenticate(s2.token), null);
  t += 13 * 3600 * 1000;
  assert.equal(await auth.authenticate(o.token), null, 'más de 12 h sin actividad');
  repo.close();
});

test('la sesión se renueva con la actividad pero tiene tope absoluto de 7 días', async () => {
  let t = new Date('2026-12-07T10:00:00Z').getTime();
  const { auth, repo } = setup(() => new Date(t));
  const o = must(await auth.setup(owner));
  for (let h = 10; h <= 160; h += 10) {
    t += 10 * 3600 * 1000;
    assert.ok(await auth.authenticate(o.token), `a las ${h} h`);
  }
  t += 10 * 3600 * 1000; // 170 h: pasó el tope de 7 días aunque hubiera actividad
  assert.equal(await auth.authenticate(o.token), null);
  repo.close();
});

// ───────────── Usuarios y roles ─────────────

test('siempre queda un propietario activo y nadie se desactiva a sí mismo', async () => {
  const { auth, repo } = setup();
  const o = must(await auth.setup(owner));
  assert.equal(failed(await auth.updateUser(o.user.id, { role: 'manager' }, o.user.id)).status, 409);
  assert.equal(failed(await auth.updateUser(o.user.id, { active: false }, o.user.id)).status, 409);
  const second = must(await auth.createUser({ name: 'Bea', email: 'bea@bar.es', password: PW, role: 'owner' }));
  assert.equal(failed(await auth.updateUser(o.user.id, { active: false }, o.user.id)).status, 409, 'ni con otro propietario puede desactivarse a sí mismo');
  must(await auth.updateUser(o.user.id, { role: 'manager' }, second.id)); // ahora sí: queda Bea
  assert.equal(failed(await auth.updateUser(second.id, { role: 'viewer' }, o.user.id)).status, 409); // Bea es la última
  assert.equal(failed(await auth.updateUser(second.id, { role: 'jefe' }, o.user.id)).status, 400);
  assert.equal(failed(await auth.createUser({ name: 'Dup', email: 'BEA@bar.es', password: PW, role: 'viewer' })).status, 409);
  repo.close();
});

test('contraseñas: cambio propio exige la actual, rota la sesión y cierra las demás; el reseteo cierra todas', async () => {
  const { auth, repo } = setup();
  const o = must(await auth.setup(owner));
  const other = must(await auth.login({ email: 'ana@bar.es', password: PW }));
  const ctx = (await auth.authenticate(o.token))!;
  assert.ok(failed(await auth.changeOwnPassword(ctx, { currentPassword: 'no-es-esa', newPassword: 'Nueva-clave-2027' })).errors?.currentPassword);
  assert.ok(failed(await auth.changeOwnPassword(ctx, { currentPassword: PW, newPassword: PW })).errors?.newPassword);
  const rotated = must(await auth.changeOwnPassword(ctx, { currentPassword: PW, newPassword: 'Nueva-clave-2027' }));
  assert.notEqual(rotated.token, o.token, 'la sesión actual rota');
  assert.equal(await auth.authenticate(o.token), null, 'el token anterior deja de valer');
  assert.ok(await auth.authenticate(rotated.token), 'la sesión nueva sigue');
  assert.equal(await auth.authenticate(other.token), null, 'las demás se cierran');
  assert.equal(failed(await auth.login({ email: 'ana@bar.es', password: PW })).status, 401);
  assert.ok((await auth.login({ email: 'ana@bar.es', password: 'Nueva-clave-2027' })).ok);
  must(await auth.resetPassword(o.user.id, { password: 'Otra-clave-2028' }));
  assert.equal(await auth.authenticate(o.token), null);
  repo.close();
});

// ───────────── Ajustes y registro ─────────────

test('ajustes: valores por defecto, validación y persistencia', async () => {
  const repo = new SqliteRepository(':memory:');
  const settings = new SettingsService(repo);
  const d = await settings.get();
  assert.equal(d.defaultVatPct, '10');
  assert.equal(d.monthlyIncomeTarget, null);
  const bad = failed(await settings.update({ businessName: '', defaultVatPct: '7', defaultTargetFoodCostPct: '0', email: 'x', phone: 'abc', monthlyIncomeTarget: '-5', taxId: '1' }));
  for (const k of ['businessName', 'defaultVatPct', 'defaultTargetFoodCostPct', 'email', 'phone', 'monthlyIncomeTarget', 'taxId']) assert.ok(bad.errors?.[k], k);
  const saved = must(await settings.update({
    businessName: 'Casa Lola', legalName: 'Lola SL', taxId: 'b-12345678', address: 'C/ Mayor 1', phone: '+34 600 000 000', email: 'hola@lola.es',
    defaultVatPct: '21', defaultTargetFoodCostPct: '28,5'.replace(',', '.'), monthlyIncomeTarget: '45000',
  }));
  assert.equal(saved.taxId, 'B12345678');
  assert.equal((await settings.get()).defaultVatPct, '21');
  must(await settings.update({ ...saved, monthlyIncomeTarget: '' }));
  assert.equal((await settings.get()).monthlyIncomeTarget, null);
  repo.close();
});

test('registro de actividad: solo se añade, se filtra y pagina', async () => {
  const repo = new SqliteRepository(':memory:');
  const audit = new AuditService(repo);
  for (let i = 1; i <= 5; i++) await audit.record({ user: { id: i % 2 ? 'u1' : 'u2', name: i % 2 ? 'Ana' : 'Leo' }, action: `Crear receta ${i}` });
  const all = await audit.list({});
  assert.equal(all.length, 5);
  assert.ok(all[0]!.id > all[4]!.id, 'más recientes primero');
  assert.equal((await audit.list({ userId: 'u2' })).length, 2);
  assert.equal((await audit.list({ q: 'receta 3' })).length, 1);
  assert.equal((await audit.list({ q: '%' })).length, 0, 'el comodín se escapa');
  assert.equal((await audit.list({ limit: 2, beforeId: all[1]!.id })).length, 2);
  const raw = (repo as unknown as { db: DatabaseSync }).db;
  assert.throws(() => raw.exec("DELETE FROM audit_log"), /no se puede eliminar/);
  assert.throws(() => raw.exec("UPDATE audit_log SET action = 'x'"), /no se puede modificar/);
  repo.close();
});

// ───────────── Permisos (tabla) ─────────────

test('permisos: tabla de roles por método y ruta', () => {
  assert.equal(requiredRole('GET', '/api/ingredients'), 'viewer');
  assert.equal(requiredRole('POST', '/api/ingredients'), 'manager');
  assert.equal(requiredRole('POST', '/api/ai/ask'), 'viewer');
  assert.equal(requiredRole('POST', '/api/compare'), 'viewer');
  assert.equal(requiredRole('POST', '/api/ai/ask/'), 'viewer');
  assert.equal(requiredRole('GET', '/api/users'), 'owner');
  assert.equal(requiredRole('GET', '/api/audit'), 'owner');
  assert.equal(requiredRole('GET', '/api/backup'), 'owner');
  assert.equal(requiredRole('POST', '/api/restore'), 'owner');
  assert.equal(requiredRole('PUT', '/api/settings'), 'owner');
  assert.equal(requiredRole('GET', '/api/settings'), 'viewer');
  assert.equal(requiredRole('DELETE', '/api/demo'), 'owner');
  assert.equal(requiredRole('PATCH', '/api/lo-que-sea'), 'manager', 'lo desconocido que modifica exige gestor');
  assert.equal(requiredRole('POST', '/api/auth/login'), 'public');
  assert.equal(requiredRole('POST', '/api/auth/logout'), 'viewer');
});

// ───────────── HTTP de extremo a extremo ─────────────

let server: Server;
let repo: SqliteRepository;
let url = '';
let dir = '';
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'brandium-acc-'));
  const dbPath = join(dir, 'b.db');
  repo = new SqliteRepository(dbPath);
  const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  const admin = {
    auth: new AuthService({ store: repo }),
    settings: new SettingsService(repo),
    audit: new AuditService(repo),
    backup: new BackupService({ store: repo, dbPath }),
  };
  server = createApp(new KitchenService({ repo }), webRoot, new PurchasingService({ repo }), new FinanceService({ repo }), undefined, undefined, admin);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); repo.close(); rmSync(dir, { recursive: true, force: true }); });

const csrfOf = (cookie: string): string =>
  /(?:^|;\s*)brandium_csrf=([^;]+)/.exec(cookie)?.[1] ?? '';
async function call(method: string, path: string, body?: unknown, cookie = '') {
  const csrf = csrfOf(cookie);
  const res = await fetch(url + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      // CSRF (S3): las mutaciones autenticadas llevan la cabecera desde la cookie.
      ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await res.text();
  let json: any = null;
  try { json = t ? JSON.parse(t) : null; } catch { /* no JSON */ }
  return { status: res.status, json, headers: res.headers, text: t };
}
const cookieOf = (r: { headers: Headers }) =>
  r.headers.getSetCookie().map((c) => c.split(';')[0]!).join('; ');
const tomato = { name: 'Tomate', category: 'Verdura', supplier: '', purchasePrice: '2', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0' };

test('HTTP: sin usuarios todo exige crear el propietario; después, iniciar sesión', async () => {
  const st = await call('GET', '/api/auth/status');
  assert.equal(st.json.setupRequired, true);
  assert.equal(st.json.user, null);
  const blocked = await call('GET', '/api/ingredients');
  assert.equal(blocked.status, 401);
  assert.equal(blocked.json.code, 'setup_required');
  assert.equal((await call('GET', '/api/health')).status, 200);
  assert.equal((await call('GET', '/index.html')).status, 200, 'la interfaz estática es pública (no contiene datos)');

  const created = await call('POST', '/api/auth/setup', owner);
  assert.equal(created.status, 201);
  const cookie = created.headers.get('set-cookie') ?? '';
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Path=\//);
  assert.equal((await call('POST', '/api/auth/setup', owner)).status, 409);

  const anon = await call('GET', '/api/ingredients');
  assert.equal(anon.status, 401);
  assert.equal(anon.json.code, 'auth_required');
  const bad = await call('POST', '/api/auth/login', { email: owner.email, password: 'incorrecta-larga' });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('set-cookie'), null);
});

test('HTTP: cada rol ve y hace solo lo suyo', async () => {
  const ownerLogin = await call('POST', '/api/auth/login', { email: owner.email, password: PW });
  const o = cookieOf(ownerLogin);
  assert.equal((await call('POST', '/api/users', { name: 'Leo', email: 'leo@bar.es', password: PW, role: 'manager' }, o)).status, 201);
  assert.equal((await call('POST', '/api/users', { name: 'Vera', email: 'vera@bar.es', password: PW, role: 'viewer' }, o)).status, 201);
  const m = cookieOf(await call('POST', '/api/auth/login', { email: 'leo@bar.es', password: PW }));
  const v = cookieOf(await call('POST', '/api/auth/login', { email: 'vera@bar.es', password: PW }));

  // Lectura: todos
  for (const c of [o, m, v]) assert.equal((await call('GET', '/api/ingredients', undefined, c)).status, 200);
  // Escritura de datos: propietario y gestor
  const made = await call('POST', '/api/ingredients', tomato, m);
  assert.equal(made.status, 201);
  assert.equal((await call('POST', '/api/ingredients', { ...tomato, name: 'Cebolla' }, v)).status, 403);
  assert.equal((await call('DELETE', `/api/ingredients/${made.json.id}`, undefined, v)).status, 403);
  assert.equal((await call('PUT', `/api/ingredients/${made.json.id}`, { ...tomato, name: 'Tomate 2' }, v)).status, 403);
  // Consultas que usan POST pero no cambian nada: el lector sí
  assert.notEqual((await call('POST', '/api/compare', { offers: [] }, v)).status, 403);
  // Administración: solo propietario
  for (const [method, path] of [['GET', '/api/users'], ['GET', '/api/audit'], ['GET', '/api/backup'], ['GET', '/api/backup/status'], ['DELETE', '/api/demo'], ['POST', '/api/demo']] as const) {
    assert.equal((await call(method, path, undefined, m)).status, 403, `gestor ${method} ${path}`);
    assert.equal((await call(method, path, undefined, v)).status, 403, `lector ${method} ${path}`);
  }
  assert.equal((await call('PUT', '/api/settings', { businessName: 'X', defaultVatPct: '10', defaultTargetFoodCostPct: '30' }, m)).status, 403);
  assert.equal((await call('GET', '/api/settings', undefined, v)).status, 200);
  assert.equal((await call('POST', '/api/restore', undefined, m)).status, 403);

  // La API de usuarios no filtra hashes
  const list = await call('GET', '/api/users', undefined, o);
  assert.equal(list.status, 200);
  assert.ok(!/passwordHash|scrypt\$|argon2|password_hash/.test(list.text));
  // Una cookie falsa no vale
  assert.equal((await call('GET', '/api/ingredients', undefined, 'brandium_session=inventado')).status, 401);
});

test('HTTP: el registro anota quién hizo cada cambio, sin lecturas ni contenido', async () => {
  const o = cookieOf(await call('POST', '/api/auth/login', { email: owner.email, password: PW }));
  const log = (await call('GET', '/api/audit?limit=200', undefined, o)).json as { userName: string; action: string; entity: string | null; detail: string }[];
  const created = log.find((e) => e.action === 'Crear ingrediente');
  assert.ok(created);
  assert.equal(created.userName, 'Leo');
  assert.ok(log.some((e) => e.action === 'Crear usuario' && e.userName === 'Ana'));
  assert.ok(log.some((e) => e.action === 'Intento de acceso fallido'));
  assert.ok(log.some((e) => e.action === 'Inicio de sesión'));
  assert.ok(!log.some((e) => e.action.startsWith('Modificar') && e.userName === 'Vera'), 'lo rechazado no se anota como hecho');
  assert.ok(!log.some((e) => /GET|Tomate|password/i.test(e.action + e.detail)), 'sin lecturas ni contenido');
  assert.equal((await call('GET', '/api/audit?limit=abc', undefined, o)).status, 400);
});

test('HTTP: ajustes, contraseña propia y cierre de sesión', async () => {
  const o = cookieOf(await call('POST', '/api/auth/login', { email: owner.email, password: PW }));
  const bad = await call('PUT', '/api/settings', { businessName: '', defaultVatPct: '5', defaultTargetFoodCostPct: '30' }, o);
  assert.equal(bad.status, 400);
  assert.ok(bad.json.errors.businessName && bad.json.errors.defaultVatPct);
  const ok = await call('PUT', '/api/settings', { businessName: 'Casa Lola', defaultVatPct: '10', defaultTargetFoodCostPct: '32', monthlyIncomeTarget: '30000' }, o);
  assert.equal(ok.status, 200);
  assert.equal((await call('GET', '/api/settings', undefined, o)).json.monthlyIncomeTarget, '30000');

  const pw = await call('POST', '/api/auth/password', { currentPassword: PW, newPassword: 'Nueva-clave-2027' }, o);
  assert.equal(pw.status, 200);
  assert.equal((await call('POST', '/api/auth/login', { email: owner.email, password: PW })).status, 401);
  const o2 = cookieOf(await call('POST', '/api/auth/login', { email: owner.email, password: 'Nueva-clave-2027' }));
  const out = await call('POST', '/api/auth/logout', {}, o2);
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/);
  assert.equal((await call('GET', '/api/ingredients', undefined, o2)).status, 401);
});

test('HTTP: peticiones de otro origen que modifican datos se rechazan aunque haya sesión', async () => {
  const o = cookieOf(await call('POST', '/api/auth/login', { email: owner.email, password: 'Nueva-clave-2027' }));
  const res = await fetch(`${url}/api/ingredients`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: o, 'x-csrf-token': csrfOf(o), Origin: 'http://evil.example' }, body: JSON.stringify(tomato) });
  assert.equal(res.status, 403);
});

test('copia de seguridad: descarga válida, sin tablas ajenas y restauración preparada y aplicada al reiniciar', async () => {
  const o = cookieOf(await call('POST', '/api/auth/login', { email: owner.email, password: 'Nueva-clave-2027' }));
  const res = await fetch(`${url}/api/backup`, { headers: { Cookie: o } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') ?? '', /brandium-copia-.*\.db/);
  const data = Buffer.from(await res.arrayBuffer());
  const file = join(dir, 'descargada.db');
  writeFileSync(file, data);
  const check = inspectBackup(file);
  assert.ok(check.ok);
  assert.equal(check.schemaVersion, SCHEMA_VERSION);
  assert.ok((check.counts?.ingredients ?? 0) >= 1);

  // Se rechaza lo que no es una copia
  const junk = await fetch(`${url}/api/restore`, { method: 'POST', headers: { Cookie: o, 'x-csrf-token': csrfOf(o), 'Content-Type': 'application/octet-stream' }, body: Buffer.from('esto no es sqlite, es texto cualquiera que ocupa más de dieciséis bytes') });
  assert.equal(junk.status, 400);
  const wrongType = await fetch(`${url}/api/restore`, { method: 'POST', headers: { Cookie: o, 'x-csrf-token': csrfOf(o), 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(wrongType.status, 415);
  assert.ok(!existsSync(pendingPath(join(dir, 'b.db'))), 'lo rechazado no deja nada preparado');

  // Una base SQLite válida pero ajena (sin tablas de Brandium) tampoco
  const foreign = join(dir, 'ajena.db');
  const f = new DatabaseSync(foreign); f.exec('CREATE TABLE x(a)'); f.close();
  const rf = await fetch(`${url}/api/restore`, { method: 'POST', headers: { Cookie: o, 'x-csrf-token': csrfOf(o), 'Content-Type': 'application/octet-stream' }, body: readFileSync(foreign) });
  assert.equal(rf.status, 400);

  // Copia válida: se prepara, se puede cancelar y se aplica al arrancar
  const st = await fetch(`${url}/api/restore`, { method: 'POST', headers: { Cookie: o, 'x-csrf-token': csrfOf(o), 'Content-Type': 'application/octet-stream' }, body: data });
  assert.equal(st.status, 202);
  assert.equal((await call('GET', '/api/backup/status', undefined, o)).json.pending !== null, true);
  assert.equal((await call('DELETE', '/api/restore', undefined, o)).json.cancelled, true);
  assert.equal((await call('GET', '/api/backup/status', undefined, o)).json.pending, null);
  assert.equal((await fetch(`${url}/api/restore`, { method: 'POST', headers: { Cookie: o, 'x-csrf-token': csrfOf(o), 'Content-Type': 'application/octet-stream' }, body: data })).status, 202);
});

test('restauración al arrancar: sustituye la base, guarda la anterior y cierra sesiones', async () => {
  const d = mkdtempSync(join(tmpdir(), 'brandium-rest-'));
  try {
    const dbPath = join(d, 'vivo.db');
    // Copia con 1 ingrediente
    const src = new SqliteRepository(join(d, 'origen.db'));
    must(await new KitchenService({ repo: src }).createIngredient(tomato));
    const srcAuth = new AuthService({ store: src, hash: fastHash, verify: fastVerify });
    must(await srcAuth.setup(owner));
    const backupFile = join(d, 'copia.db');
    await src.backupTo(backupFile);
    src.close();

    // Base viva con 2 ingredientes
    const live = new SqliteRepository(dbPath);
    const k = new KitchenService({ repo: live });
    must(await k.createIngredient(tomato)); must(await k.createIngredient({ ...tomato, name: 'Cebolla' }));
    live.close();

    assert.equal(applyPendingRestore(dbPath), null, 'sin nada preparado no hace nada');
    writeFileSync(pendingPath(dbPath), readFileSync(backupFile));
    const safety = applyPendingRestore(dbPath);
    assert.ok(safety && existsSync(safety));
    assert.ok(!existsSync(pendingPath(dbPath)));

    const after = new SqliteRepository(dbPath);
    assert.equal((await after.listIngredients()).length, 1);
    assert.equal(await after.countUsers(), 1);
    after.close();
    const old = new SqliteRepository(safety);
    assert.equal((await old.listIngredients()).length, 2, 'la base anterior se conserva');
    old.close();

    // Una restauración pendiente corrupta se descarta sin tocar la base
    writeFileSync(pendingPath(dbPath), Buffer.from('SQLite format 3\0basura'));
    assert.equal(applyPendingRestore(dbPath), null);
    assert.ok(!existsSync(pendingPath(dbPath)));
    const still = new SqliteRepository(dbPath);
    assert.equal((await still.listIngredients()).length, 1);
    still.close();
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('migración a v4: conserva datos, crea cuentas y empresa histórica, y deja copia previa', async () => {
  const d = mkdtempSync(join(tmpdir(), 'brandium-mig3-'));
  try {
    const path = join(d, 'b.db');
    const first = new SqliteRepository(path);
    must(await new KitchenService({ repo: first }).createIngredient(tomato));
    first.close();
    const raw = new DatabaseSync(path);
    raw.exec('DROP TABLE audit_log; DROP TABLE settings; DROP TABLE sessions; DROP TABLE users; PRAGMA user_version = 2;');
    raw.close();
    const up = new SqliteRepository(path);
    assert.equal((await up.listIngredients()).length, 1);
    assert.equal(await up.countUsers(), 0);
    assert.equal(up.schemaVersion(), SCHEMA_VERSION);
    up.close();
    assert.ok(readdirSync(d).some((f) => f.includes('.pre-v3-') && f.endsWith('.bak')));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
