import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { PgPool } from '../src/data/postgres/types.ts';
import { migrate } from '../src/data/postgres/migrations.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { AuthService } from '../src/services/authService.ts';
import { base32Decode, normalizeRecoveryCode, totpAt } from '../src/services/totp.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, openPool, type TestDb } from './helpers/pgTestDb.ts';

/**
 * 2FA TOTP sobre PostgreSQL REAL: migración 0016, flujo completo de
 * activación/login/recuperación/desactivación con el usuario de aplicación
 * sin privilegios (hereda brandium_app, sin BYPASSRLS), secreto solo
 * cifrado y códigos de recuperación solo hasheados en la base.
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

const PW = 'Clave-segura-2026';
const KEY = new Uint8Array(32).map((_, i) => i + 1); // clave de prueba
const fastHash = async (p: string) => `fast:${p}`;
const fastVerify = async (p: string, h: string) => h === `fast:${p}`;

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? '')}`);
  return r.value;
}
const failed = <T>(r: ServiceResult<T>) => {
  assert.ok(!r.ok, 'se esperaba un error');
  return r as Extract<ServiceResult<T>, { ok: false }>;
};

describe('2FA TOTP en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  let auth: AuthService;
  let t = new Date('2026-12-21T10:00:00Z').getTime();

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(16), 'la migración 0016_2fa_totp se aplica');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_test_2fa') THEN
        CREATE ROLE brandium_app_test_2fa LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_test_2fa');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_test_2fa:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);
    auth = new AuthService({
      store: repo, now: () => new Date(t), hash: fastHash, verify: fastVerify,
      twoFactorEncryptionKey: KEY,
    });
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_test_2fa').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_test_2fa').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('migración 0016: tablas de identidad sin RLS; negocio sigue con RLS + FORCE', async () => {
    const rls = await admin.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1::text[])`,
      [['user_two_factor', 'user_recovery_codes', 'ingredients', 'deposits']],
    );
    const byName = new Map((rls.rows as Array<Record<string, unknown>>).map((r) => [r.relname, r]));
    for (const table of ['user_two_factor', 'user_recovery_codes']) {
      assert.equal(byName.get(table)?.relrowsecurity, false, `${table}: identidad global sin RLS, como auth_tokens`);
    }
    for (const table of ['ingredients', 'deposits']) {
      assert.equal(byName.get(table)?.relrowsecurity, true, `${table}: RLS intacta`);
      assert.equal(byName.get(table)?.relforcerowsecurity, true, `${table}: FORCE intacto`);
    }
  });

  test('flujo completo: activar, login TOTP, replay, recuperación, desactivar', async () => {
    const setup = must(await auth.setup({ name: 'Ana', email: 'ana@bar.es', password: PW }));
    const ctx = await auth.authenticate(setup.token);
    assert.ok(ctx);

    const begin = must(await auth.beginTwoFactorSetup(ctx, { currentPassword: PW }, '1.2.3.4'));
    const secret = base32Decode(begin.secret)!;
    const confirm = must(await auth.confirmTwoFactorSetup(ctx, { code: totpAt(secret, t) }, '1.2.3.4'));
    assert.equal(confirm.recoveryCodes.length, 10);

    // En la base: secreto cifrado (no base32) y códigos solo hasheados.
    const rows = await admin.query('SELECT secret_ciphertext, status FROM user_two_factor');
    assert.equal(rows.rows.length, 1);
    assert.ok(String(rows.rows[0]!.secret_ciphertext).startsWith('v1.'));
    assert.ok(!String(rows.rows[0]!.secret_ciphertext).includes(begin.secret));
    assert.equal(rows.rows[0]!.status, 'enabled');
    const hashes = await admin.query('SELECT code_hash FROM user_recovery_codes');
    assert.equal(hashes.rows.length, 10);
    for (const plain of confirm.recoveryCodes) {
      const expected = createHash('sha256').update(normalizeRecoveryCode(plain)!).digest('hex');
      assert.ok(hashes.rows.some((r) => r.code_hash === expected));
      assert.ok(!hashes.rows.some((r) => String(r.code_hash).includes(normalizeRecoveryCode(plain)!)));
    }

    t += 31_000;
    assert.equal(failed(await auth.login({ email: 'ana@bar.es', password: PW }, '1.2.3.4')).code,
      'two_factor_required');
    const code = totpAt(secret, t);
    must(await auth.login({ email: 'ana@bar.es', password: PW, twoFactorCode: code }, '1.2.3.4'));
    assert.equal(failed(await auth.login(
      { email: 'ana@bar.es', password: PW, twoFactorCode: code }, '1.2.3.4')).status, 401,
    'replay rechazado también en PostgreSQL');

    must(await auth.login(
      { email: 'ana@bar.es', password: PW, twoFactorCode: confirm.recoveryCodes[0] }, '1.2.3.4'));
    assert.equal(failed(await auth.login(
      { email: 'ana@bar.es', password: PW, twoFactorCode: confirm.recoveryCodes[0] }, '1.2.3.4')).status,
    401, 'código de recuperación de un solo uso');

    t += 31_000;
    const ctx2 = await auth.authenticate(setup.token);
    assert.ok(ctx2, 'la sesión que activó sigue viva');
    must(await auth.disableTwoFactor(ctx2,
      { currentPassword: PW, code: totpAt(secret, t) }, '1.2.3.4'));
    must(await auth.login({ email: 'ana@bar.es', password: PW }, '1.2.3.4'));
    const left = await admin.query(
      'SELECT (SELECT count(*)::int FROM user_two_factor) AS tf, (SELECT count(*)::int FROM user_recovery_codes) AS rc');
    assert.equal(left.rows[0]!.tf, 0);
    assert.equal(left.rows[0]!.rc, 0);
  });
});
