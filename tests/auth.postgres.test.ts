import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { PgPool } from '../src/data/postgres/types.ts';
import { migrate } from '../src/data/postgres/migrations.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { AuthService } from '../src/services/authService.ts';
import type { MailMessage, MailProvider } from '../src/services/mailer.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, openPool, type TestDb } from './helpers/pgTestDb.ts';

/**
 * S3 sobre PostgreSQL REAL: registro con verificación, recuperación, límites
 * persistentes y la migración 0003, con el usuario de aplicación sin privilegios
 * (hereda brandium_app, sin BYPASSRLS) como en producción.
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

const PW = 'Clave-segura-2026';
const fastHash = async (p: string) => `fast:${p}`;
const fastVerify = async (p: string, h: string) => h === `fast:${p}`;

class CaptureMailer implements MailProvider {
  readonly name = 'capture';
  readonly sent: MailMessage[] = [];
  async send(message: MailMessage): Promise<void> { this.sent.push(message); }
  tokenFor(email: string): string {
    const m = [...this.sent].reverse().find((x) => x.to === email);
    assert.ok(m, `sin correo para ${email}`);
    return /token=([A-Za-z0-9_-]+)/.exec(m.text)![1]!;
  }
}

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? '')}`);
  return r.value;
}
const failed = <T>(r: ServiceResult<T>) => {
  assert.ok(!r.ok, 'se esperaba un error');
  return r as Extract<ServiceResult<T>, { ok: false }>;
};

describe('auth S3 en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  let auth: AuthService;
  const mailer = new CaptureMailer();

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(3), 'la migración 0003_auth se aplica');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_test_s3') THEN
        CREATE ROLE brandium_app_test_s3 LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_test_s3');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_test_s3:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);
    auth = new AuthService({
      store: repo, hash: fastHash, verify: fastVerify, mailer, appBaseUrl: 'https://brandium.example',
    });
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_test_s3').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_test_s3').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('migración 0003: email_verified_at, auth_tokens y auth_events sin RLS; negocio con RLS', async () => {
    const cols = await admin.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'email_verified_at'`);
    assert.equal(cols.rows.length, 1);
    const rls = await admin.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace
          AND relname = ANY($1::text[])`,
      [['auth_tokens', 'auth_events', 'ingredients', 'users', 'sessions']],
    );
    const byName = new Map((rls.rows as Array<Record<string, unknown>>).map((r) => [r.relname, r]));
    // Identidad global sin RLS (como users/sessions); las tablas de negocio intactas.
    for (const t of ['auth_tokens', 'auth_events', 'users', 'sessions']) {
      assert.equal(byName.get(t)?.relrowsecurity, false, `${t} no debe tener RLS`);
    }
    assert.equal(byName.get('ingredients')?.relrowsecurity, true);
    assert.equal(byName.get('ingredients')?.relforcerowsecurity, true);
  });

  test('registro, verificación, login y recuperación completos con el usuario de aplicación', async () => {
    const reg = must(await auth.register(
      { name: 'Ana', email: 'ana@bar.es', password: PW, companyName: 'Bar Ana' }, '1.1.1.1'));
    assert.equal(reg.verificationRequired, true);
    assert.equal(failed(await auth.login({ email: 'ana@bar.es', password: PW })).status, 403);
    must(await auth.verifyEmail({ token: mailer.tokenFor('ana@bar.es') }));
    const login = must(await auth.login({ email: 'ana@bar.es', password: PW }));
    assert.equal(login.tenant?.name, 'Bar Ana');
    assert.equal(login.user.tenantRole, 'owner');
    assert.ok(await auth.authenticate(login.token));

    // Recuperación: revoca la sesión y cambia la contraseña.
    must(await auth.requestPasswordReset({ email: 'ana@bar.es' }, '1.1.1.1'));
    must(await auth.resetPasswordWithToken({ token: mailer.tokenFor('ana@bar.es'), newPassword: 'Nueva-clave-2027' }));
    assert.equal(await auth.authenticate(login.token), null);
    assert.ok(must(await auth.login({ email: 'ana@bar.es', password: 'Nueva-clave-2027' })).token);
  });

  test('límites persistentes y aislamiento: otra empresa no ve los datos', async () => {
    for (let i = 0; i < 5; i++) {
      assert.equal(failed(await auth.login({ email: 'ana@bar.es', password: 'mala-mala-mala' }, '9.9.9.9')).status, 401);
    }
    assert.equal(failed(await auth.login({ email: 'ana@bar.es', password: 'Nueva-clave-2027' }, '9.9.9.9')).status, 429);

    must(await auth.register({ name: 'Bea', email: 'bea@bar.es', password: PW, companyName: 'Bar Bea' }, '2.2.2.2'));
    must(await auth.verifyEmail({ token: mailer.tokenFor('bea@bar.es') }));
    const bea = must(await auth.login({ email: 'bea@bar.es', password: PW }));
    assert.notEqual(bea.tenant?.id, must(await auth.login({ email: 'ana@bar.es', password: 'Nueva-clave-2027' }, '3.3.3.3')).tenant?.id);
    // Sin membresía en la empresa de Ana: cambiar a ella se rechaza.
    const ana = must(await auth.login({ email: 'ana@bar.es', password: 'Nueva-clave-2027' }, '3.3.3.3'));
    const ctx = (await auth.authenticate(bea.token))!;
    assert.equal(failed(await auth.tenants.switchTenant(ctx.sessionId, bea.user.id, ana.tenant!.id)).status, 403);
  });
});
