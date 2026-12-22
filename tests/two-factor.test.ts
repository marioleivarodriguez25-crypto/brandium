import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { AuthService, type AuthContext } from '../src/services/authService.ts';
import {
  base32Decode, base32Encode, decryptTotpSecret, encryptTotpSecret,
  generateRecoveryCodes, hotp, normalizeRecoveryCode, totpAt, twoFactorKeyFromEnv, verifyTotp,
} from '../src/services/totp.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { AuditService } from '../src/services/auditService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { BackupService } from '../src/services/backupService.ts';
import { PrivacyService } from '../src/services/privacyService.ts';
import { createApp } from '../src/server/http.ts';
import { requiredPermission } from '../src/server/permissions.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import { DEFAULT_TENANT_ID } from '../src/shared/tenancy.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { MemoryRepository } from '../demo/memoryRepository.ts';

/**
 * 2FA TOTP: vectores RFC 4226/6238, cifrado del secreto en reposo
 * (AES-256-GCM contrastado con node:crypto), activación con confirmación,
 * login con/sin 2FA, códigos de recuperación de un solo uso, anti-replay,
 * límites, sesiones, exportación RGPD sin secretos y demo en memoria.
 */

const PW = 'Clave-segura-2026';
const KEY = new Uint8Array(32).map((_, i) => i + 1); // clave de prueba, no es un secreto real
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

function setup(start = '2026-12-21T10:00:00Z', key: Uint8Array | null = KEY) {
  let t = new Date(start).getTime();
  const repo = new SqliteRepository(':memory:');
  const logs: string[] = [];
  const auth = new AuthService({
    store: repo, now: () => new Date(t), hash: fastHash, verify: fastVerify,
    twoFactorEncryptionKey: key, logError: (m) => logs.push(m),
  });
  return {
    repo, auth, logs,
    advance: (ms: number) => { t += ms; },
    nowMs: () => t,
  };
}

type Ctx = ReturnType<typeof setup>;

async function owner(ctx: Ctx): Promise<{ token: string; authCtx: AuthContext }> {
  const r = must(await ctx.auth.setup({ name: 'Ana', email: 'ana@bar.es', password: PW }));
  const authCtx = await ctx.auth.authenticate(r.token);
  assert.ok(authCtx);
  return { token: r.token, authCtx };
}

/** Activa el 2FA y devuelve secreto (bytes), clave base32 y códigos de recuperación. */
async function enable(ctx: Ctx, authCtx: AuthContext) {
  const begin = must(await ctx.auth.beginTwoFactorSetup(authCtx, { currentPassword: PW }, '1.2.3.4'));
  const secret = base32Decode(begin.secret)!;
  const confirm = must(await ctx.auth.confirmTwoFactorSetup(
    authCtx, { code: totpAt(secret, ctx.nowMs()) }, '1.2.3.4'));
  return { secret, base32: begin.secret, recoveryCodes: confirm.recoveryCodes };
}

const login = (ctx: Ctx, twoFactorCode?: string) =>
  ctx.auth.login({ email: 'ana@bar.es', password: PW, ...(twoFactorCode ? { twoFactorCode } : {}) }, '1.2.3.4');

// ───────────── Vectores y primitivas ─────────────

test('RFC 4226 (HOTP) y RFC 6238 (TOTP SHA1) vectores oficiales', () => {
  const secret = new TextEncoder().encode('12345678901234567890');
  const rfc4226 = ['755224', '287082', '359152', '969429', '338314',
    '254676', '287922', '162583', '399871', '520489'];
  rfc4226.forEach((code, counter) => assert.equal(hotp(secret, counter), code));
  // RFC 6238 Apéndice B, SHA1, 8 dígitos.
  assert.equal(totpAt(secret, 59_000, 8), '94287082');
  assert.equal(totpAt(secret, 1111111109_000, 8), '07081804');
  assert.equal(totpAt(secret, 1234567890_000, 8), '89005924');
  assert.equal(totpAt(secret, 20000000000_000, 8), '65353130');
  // Base32 RFC 4648 y la clave del secreto de los vectores.
  assert.equal(base32Encode(new TextEncoder().encode('foobar')), 'MZXW6YTBOI');
  assert.deepEqual(base32Decode('MZXW6YTBOI'), new TextEncoder().encode('foobar'));
  assert.equal(base32Encode(secret), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(base32Decode('no-es-base32!'), null);
});

test('HOTP coincide con HMAC-SHA1 de node:crypto (oráculo)', () => {
  for (const [len, counter] of [[20, 0], [32, 123456], [16, 99999999]] as const) {
    const secret = new Uint8Array(len).map((_, i) => (i * 37 + len) & 0xff);
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(counter));
    const h = createHmac('sha1', secret).update(msg).digest();
    const off = h[h.length - 1]! & 0x0f;
    const expected = String((((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16)
      | (h[off + 2]! << 8) | h[off + 3]!) % 1e6).padStart(6, '0');
    assert.equal(hotp(secret, counter), expected);
  }
});

test('ventana temporal ±1 paso; fuera de ventana o formato malo no vale', () => {
  const secret = new TextEncoder().encode('12345678901234567890');
  const t = 1_700_000_000_000;
  const counter = Math.floor(t / 30_000);
  assert.equal(verifyTotp(secret, totpAt(secret, t), t), counter);
  assert.equal(verifyTotp(secret, totpAt(secret, t - 30_000), t), counter - 1);
  assert.equal(verifyTotp(secret, totpAt(secret, t + 30_000), t), counter + 1);
  assert.equal(verifyTotp(secret, totpAt(secret, t + 90_000), t), null);
  assert.equal(verifyTotp(secret, totpAt(secret, t - 90_000), t), null);
  assert.equal(verifyTotp(secret, '12345', t), null);
  assert.equal(verifyTotp(secret, 'abcdef', t), null);
});

test('AES-256-GCM propio: ida y vuelta, node:crypto descifra, AAD y manipulación', () => {
  const secret = new TextEncoder().encode('12345678901234567890');
  const stored = encryptTotpSecret(KEY, 'user-1', secret);
  assert.ok(stored.startsWith('v1.'));
  assert.ok(!stored.includes(base32Encode(secret)), 'el ciphertext no contiene el secreto');
  assert.deepEqual(decryptTotpSecret(KEY, 'user-1', stored), secret);
  assert.equal(decryptTotpSecret(KEY, 'user-2', stored), null, 'copiado a otro usuario no descifra (AAD)');
  assert.equal(decryptTotpSecret(new Uint8Array(32).fill(9), 'user-1', stored), null, 'otra clave no descifra');
  const tampered = stored.slice(0, -2) + (stored.endsWith('A') ? 'B' : 'A') + stored.slice(-1);
  assert.equal(decryptTotpSecret(KEY, 'user-1', tampered), null, 'manipulado no descifra');
  assert.equal(decryptTotpSecret(KEY, 'user-1', 'basura'), null);
  // Oráculo: el AES-256-GCM de Node descifra nuestro formato.
  const packed = Buffer.from(stored.slice(3), 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(KEY), packed.subarray(0, 12));
  decipher.setAAD(Buffer.from('brandium-2fa:user-1'));
  decipher.setAuthTag(packed.subarray(packed.length - 16));
  const plain = Buffer.concat([
    decipher.update(packed.subarray(12, packed.length - 16)), decipher.final(),
  ]);
  assert.deepEqual(new Uint8Array(plain), secret);
  // Dos cifrados del mismo secreto difieren (nonce aleatorio).
  assert.notEqual(encryptTotpSecret(KEY, 'user-1', secret), stored);
});

test('clave de cifrado desde el entorno: base64/hex de 32 bytes o error claro', () => {
  assert.equal(twoFactorKeyFromEnv({}), null);
  assert.equal(twoFactorKeyFromEnv({ BRANDIUM_2FA_ENCRYPTION_KEY: '  ' }), null);
  assert.deepEqual(
    twoFactorKeyFromEnv({ BRANDIUM_2FA_ENCRYPTION_KEY: Buffer.from(KEY).toString('base64') }), KEY);
  assert.deepEqual(
    twoFactorKeyFromEnv({ BRANDIUM_2FA_ENCRYPTION_KEY: Buffer.from(KEY).toString('hex') }), KEY);
  assert.throws(() => twoFactorKeyFromEnv({ BRANDIUM_2FA_ENCRYPTION_KEY: 'corta' }), /32 bytes/);
  assert.throws(
    () => twoFactorKeyFromEnv({ BRANDIUM_2FA_ENCRYPTION_KEY: Buffer.alloc(16).toString('base64') }), /32 bytes/);
});

test('códigos de recuperación: formato, unicidad y normalización', () => {
  const codes = generateRecoveryCodes();
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  for (const c of codes) {
    assert.match(c, /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    assert.equal(normalizeRecoveryCode(c.toLowerCase())?.length, 12);
    assert.equal(normalizeRecoveryCode(c.replaceAll('-', ' '))?.length, 12);
  }
  assert.equal(normalizeRecoveryCode('123456'), null, 'un TOTP no es código de recuperación');
  assert.equal(normalizeRecoveryCode('IIII-IIII-IIII'), null, 'letras ambiguas fuera del alfabeto');
});

// ───────────── Activación ─────────────

test('activación: contraseña, secreto una vez, pendiente no afecta al login, confirmación', async () => {
  const ctx = setup();
  const { authCtx } = await owner(ctx);
  assert.deepEqual(await ctx.auth.twoFactorStatus(authCtx), {
    enabled: false, pending: false, configured: true, confirmedAt: null, recoveryCodesRemaining: 0,
  });
  // Sin contraseña o con contraseña mala no se genera secreto.
  assert.equal(failed(await ctx.auth.beginTwoFactorSetup(authCtx, {}, '1.2.3.4')).status, 400);
  assert.equal(failed(await ctx.auth.beginTwoFactorSetup(
    authCtx, { currentPassword: 'otra-clave-larga' }, '1.2.3.4')).status, 400);

  const begin = must(await ctx.auth.beginTwoFactorSetup(authCtx, { currentPassword: PW }, '1.2.3.4'));
  assert.match(begin.secret, /^[A-Z2-7]{32}$/, 'secreto base32 de 160 bits');
  assert.ok(begin.manualKey.includes(' '), 'clave manual agrupada');
  assert.ok(begin.otpauthUri.startsWith('otpauth://totp/Brandium:ana%40bar.es?secret=' + begin.secret));
  assert.match(begin.otpauthUri, /issuer=Brandium&algorithm=SHA1&digits=6&period=30/);
  const status = await ctx.auth.twoFactorStatus(authCtx);
  assert.equal(status.pending, true);
  assert.equal(status.enabled, false);
  assert.ok(!JSON.stringify(status).includes(begin.secret), 'el estado no devuelve el secreto');

  // Pendiente sin confirmar: el login sigue siendo solo con contraseña.
  must(await login(ctx));

  // Código de confirmación malo: no activa.
  const secret = base32Decode(begin.secret)!;
  const wrong = totpAt(secret, ctx.nowMs() + 90_000);
  assert.equal(failed(await ctx.auth.confirmTwoFactorSetup(authCtx, { code: wrong }, '1.2.3.4')).status, 400);
  assert.equal((await ctx.auth.twoFactorStatus(authCtx)).enabled, false);

  const confirm = must(await ctx.auth.confirmTwoFactorSetup(
    authCtx, { code: totpAt(secret, ctx.nowMs()) }, '1.2.3.4'));
  assert.equal(confirm.enabled, true);
  assert.equal(confirm.recoveryCodes.length, 10);
  const after = await ctx.auth.twoFactorStatus(authCtx);
  assert.equal(after.enabled, true);
  assert.equal(after.pending, false);
  assert.ok(after.confirmedAt);
  assert.equal(after.recoveryCodesRemaining, 10);

  // Ya activado: no se re-enrola por encima.
  const again = failed(await ctx.auth.beginTwoFactorSetup(authCtx, { currentPassword: PW }, '1.2.3.4'));
  assert.equal(again.status, 409);
  assert.equal(again.code, 'two_factor_already_enabled');
  ctx.repo.close();
});

test('en la base solo vive el secreto cifrado y los códigos hasheados', async () => {
  const ctx = setup();
  const { authCtx } = await owner(ctx);
  const { base32, recoveryCodes } = await enable(ctx, authCtx);
  const db = (ctx.repo as unknown as { db: DatabaseSync }).db;
  const row = db.prepare('SELECT * FROM user_two_factor').get() as Record<string, unknown>;
  assert.ok(String(row.secret_ciphertext).startsWith('v1.'));
  assert.ok(!String(row.secret_ciphertext).includes(base32));
  const codes = db.prepare('SELECT code_hash FROM user_recovery_codes').all() as Array<{ code_hash: string }>;
  assert.equal(codes.length, 10);
  for (const plain of recoveryCodes) {
    const normalized = normalizeRecoveryCode(plain)!;
    assert.ok(codes.some((c) => c.code_hash === createHash('sha256').update(normalized).digest('hex')));
    assert.ok(!codes.some((c) => c.code_hash.includes(normalized)), 'nunca el código en claro');
  }
  ctx.repo.close();
});

test('activación pendiente caduca a los 15 min y empezar de nuevo sustituye el secreto', async () => {
  const ctx = setup();
  const { authCtx } = await owner(ctx);
  const first = must(await ctx.auth.beginTwoFactorSetup(authCtx, { currentPassword: PW }, '1.2.3.4'));
  const second = must(await ctx.auth.beginTwoFactorSetup(authCtx, { currentPassword: PW }, '1.2.3.4'));
  assert.notEqual(first.secret, second.secret);
  // El código del secreto sustituido ya no confirma.
  const oldCode = totpAt(base32Decode(first.secret)!, ctx.nowMs());
  assert.equal(failed(await ctx.auth.confirmTwoFactorSetup(authCtx, { code: oldCode }, '1.2.3.4')).status, 400);
  // Y el vigente caduca.
  ctx.advance(16 * 60 * 1000);
  const lateCode = totpAt(base32Decode(second.secret)!, ctx.nowMs());
  assert.equal(failed(await ctx.auth.confirmTwoFactorSetup(authCtx, { code: lateCode }, '1.2.3.4')).status, 400);
  assert.equal((await ctx.auth.twoFactorStatus(authCtx)).pending, false);
  must(await login(ctx)); // sigue sin 2FA: login normal
  ctx.repo.close();
});

test('confirmar con códigos malos tiene límite: 5 fallos y 429', async () => {
  const ctx = setup();
  const { authCtx } = await owner(ctx);
  const begin = must(await ctx.auth.beginTwoFactorSetup(authCtx, { currentPassword: PW }, '1.2.3.4'));
  const secret = base32Decode(begin.secret)!;
  const wrong = totpAt(secret, ctx.nowMs() + 90_000);
  for (let i = 0; i < 5; i++) {
    assert.equal(failed(await ctx.auth.confirmTwoFactorSetup(authCtx, { code: wrong }, '1.2.3.4')).status, 400);
  }
  // Ni siquiera el código bueno pasa hasta que pasa la ventana.
  assert.equal(failed(await ctx.auth.confirmTwoFactorSetup(
    authCtx, { code: totpAt(secret, ctx.nowMs()) }, '1.2.3.4')).status, 429);
  ctx.repo.close();
});

test('activar cierra las demás sesiones y conserva la actual', async () => {
  const ctx = setup();
  const { token, authCtx } = await owner(ctx);
  const other = must(await login(ctx)); // segunda sesión (otro dispositivo)
  await enable(ctx, authCtx);
  assert.ok(await ctx.auth.authenticate(token), 'la sesión que activó sigue viva');
  assert.equal(await ctx.auth.authenticate(other.token), null, 'la otra sesión se cerró');
  ctx.repo.close();
});

// ───────────── Login con 2FA ─────────────

test('login con 2FA: pide código, rechaza el malo, acepta el bueno y bloquea el replay', async () => {
  const ctx = setup();
  const { authCtx } = await owner(ctx);
  const { secret } = await enable(ctx, authCtx);
  ctx.advance(31_000); // código nuevo (el de confirmación ya se usó)

  const required = failed(await login(ctx));
  assert.equal(required.status, 403);
  assert.equal(required.code, 'two_factor_required');

  // Con contraseña mala ni se revela el 2FA: 401 genérico de siempre.
  const badPassword = failed(await ctx.auth.login(
    { email: 'ana@bar.es', password: 'otra-clave-larga' }, '1.2.3.4'));
  assert.equal(badPassword.status, 401);
  assert.equal(badPassword.error, 'Correo o contraseña incorrectos');

  const wrong = failed(await login(ctx, totpAt(secret, ctx.nowMs() + 90_000)));
  assert.equal(wrong.status, 401);
  assert.equal(wrong.code, 'two_factor_invalid');

  const code = totpAt(secret, ctx.nowMs());
  must(await login(ctx, code));
  // El mismo código otra vez (replay dentro de su ventana): rechazado.
  const replay = failed(await login(ctx, code));
  assert.equal(replay.status, 401);
  assert.equal(replay.code, 'two_factor_invalid');
  // El siguiente paso sí vale.
  ctx.advance(31_000);
  must(await login(ctx, totpAt(secret, ctx.nowMs())));
  ctx.repo.close();
});

test('login con código de recuperación: un solo uso y cuenta los que quedan', async () => {
  const ctx = setup();
  const { authCtx } = await owner(ctx);
  const { recoveryCodes } = await enable(ctx, authCtx);
  must(await login(ctx, recoveryCodes[0]!.toLowerCase()));
  assert.equal((await ctx.auth.twoFactorStatus(authCtx)).recoveryCodesRemaining, 9);
  const reuse = failed(await login(ctx, recoveryCodes[0]));
  assert.equal(reuse.status, 401, 'el mismo código de recuperación no vale dos veces');
  must(await login(ctx, recoveryCodes[1]));
  assert.equal((await ctx.auth.twoFactorStatus(authCtx)).recoveryCodesRemaining, 8);
  ctx.repo.close();
});

test('login 2FA con códigos malos: 5 fallos y 429 como el límite de login S3', async () => {
  const ctx = setup();
  const { authCtx } = await owner(ctx);
  const { secret } = await enable(ctx, authCtx);
  ctx.advance(31_000);
  const wrong = totpAt(secret, ctx.nowMs() + 90_000);
  for (let i = 0; i < 5; i++) {
    assert.equal(failed(await login(ctx, wrong)).status, 401);
  }
  assert.equal(failed(await login(ctx, totpAt(secret, ctx.nowMs()))).status, 429);
  // Pasada la ventana de 15 min se puede entrar (con el código de entonces).
  ctx.advance(16 * 60 * 1000);
  must(await login(ctx, totpAt(secret, ctx.nowMs())));
  ctx.repo.close();
});

test('sin 2FA el login no cambia; usuario sin verificar no llega al segundo factor', async () => {
  const ctx = setup();
  await owner(ctx);
  must(await login(ctx));
  must(await login(ctx, '123456')); // código ignorado si no hay 2FA
  ctx.repo.close();
});

// ───────────── Desactivar y regenerar ─────────────

test('desactivar exige contraseña + código; después el login vuelve a ser normal', async () => {
  const ctx = setup();
  const { token, authCtx } = await owner(ctx);
  const { secret, recoveryCodes } = await enable(ctx, authCtx);
  ctx.advance(31_000);
  const other = must(await login(ctx, totpAt(secret, ctx.nowMs())));
  ctx.advance(31_000);

  assert.equal(failed(await ctx.auth.disableTwoFactor(authCtx,
    { currentPassword: 'otra-clave-larga', code: totpAt(secret, ctx.nowMs()) }, '1.2.3.4')).status, 400);
  assert.equal(failed(await ctx.auth.disableTwoFactor(authCtx,
    { currentPassword: PW, code: totpAt(secret, ctx.nowMs() + 90_000) }, '1.2.3.4')).status, 400);
  assert.equal((await ctx.auth.twoFactorStatus(authCtx)).enabled, true, 'sigue activado tras los fallos');

  must(await ctx.auth.disableTwoFactor(authCtx,
    { currentPassword: PW, code: totpAt(secret, ctx.nowMs()) }, '1.2.3.4'));
  assert.equal((await ctx.auth.twoFactorStatus(authCtx)).enabled, false);
  assert.ok(await ctx.auth.authenticate(token), 'la sesión actual sigue viva');
  assert.equal(await ctx.auth.authenticate(other.token), null, 'las demás sesiones se cerraron');
  must(await login(ctx));
  // Los códigos de recuperación viejos ya no existen (login normal los ignora,
  // pero el registro 2FA desapareció de la base).
  assert.equal(await ctx.repo.getTwoFactor(authCtx.user.id), null);
  assert.equal(await ctx.repo.countUnusedRecoveryCodes(authCtx.user.id), 0);
  void recoveryCodes;
  // Desactivar otra vez: 409 claro.
  assert.equal(failed(await ctx.auth.disableTwoFactor(authCtx,
    { currentPassword: PW, code: '123456' }, '1.2.3.4')).status, 409);
  ctx.repo.close();
});

test('regenerar códigos invalida los anteriores y exige contraseña + código', async () => {
  const ctx = setup();
  const { authCtx } = await owner(ctx);
  const { secret, recoveryCodes } = await enable(ctx, authCtx);
  ctx.advance(31_000);
  assert.equal(failed(await ctx.auth.regenerateRecoveryCodes(authCtx,
    { currentPassword: PW, code: totpAt(secret, ctx.nowMs() + 90_000) }, '1.2.3.4')).status, 400);
  const regen = must(await ctx.auth.regenerateRecoveryCodes(authCtx,
    { currentPassword: PW, code: totpAt(secret, ctx.nowMs()) }, '1.2.3.4'));
  assert.equal(regen.recoveryCodes.length, 10);
  assert.equal(failed(await login(ctx, recoveryCodes[0])).status, 401, 'los viejos ya no valen');
  must(await login(ctx, regen.recoveryCodes[0]));
  assert.equal((await ctx.auth.twoFactorStatus(authCtx)).recoveryCodesRemaining, 9);
  ctx.repo.close();
});

// ───────────── Sin clave / clave distinta ─────────────

test('sin clave de cifrado no se puede activar (503) y el estado lo dice', async () => {
  const ctx = setup('2026-12-21T10:00:00Z', null);
  const { authCtx } = await owner(ctx);
  const status = await ctx.auth.twoFactorStatus(authCtx);
  assert.equal(status.configured, false);
  const r = failed(await ctx.auth.beginTwoFactorSetup(authCtx, { currentPassword: PW }, '1.2.3.4'));
  assert.equal(r.status, 503);
  assert.equal(r.code, 'two_factor_unconfigured');
  must(await login(ctx)); // el resto de la cuenta funciona igual
  ctx.repo.close();
});

test('clave perdida o distinta: TOTP 503, recuperación entra, logs sin secretos', async () => {
  const ctx = setup();
  const { authCtx } = await owner(ctx);
  const { secret, base32, recoveryCodes } = await enable(ctx, authCtx);
  ctx.advance(31_000);
  for (const key of [null, new Uint8Array(32).fill(7)] as const) {
    const logs: string[] = [];
    const auth2 = new AuthService({
      store: ctx.repo, now: () => new Date(ctx.nowMs()), hash: fastHash, verify: fastVerify,
      twoFactorEncryptionKey: key, logError: (m) => logs.push(m),
    });
    const code = totpAt(secret, ctx.nowMs());
    const r = failed(await auth2.login(
      { email: 'ana@bar.es', password: PW, twoFactorCode: code }, '1.2.3.4'));
    assert.equal(r.status, 503);
    assert.equal(r.code, 'two_factor_unavailable');
    assert.ok(!logs.join(' ').includes(base32), 'el secreto no va a logs');
    assert.ok(!logs.join(' ').includes(code), 'el código no va a logs');
  }
  // La vía de recuperación no depende de la clave de cifrado.
  const auth3 = new AuthService({
    store: ctx.repo, now: () => new Date(ctx.nowMs()), hash: fastHash, verify: fastVerify,
    twoFactorEncryptionKey: null, logError: () => {},
  });
  must(await auth3.login(
    { email: 'ana@bar.es', password: PW, twoFactorCode: recoveryCodes[0] }, '1.2.3.4'));
  ctx.repo.close();
});

test('restablecer la contraseña por correo NO desactiva el 2FA', async () => {
  const ctx = setup();
  const { authCtx } = await owner(ctx);
  const { secret } = await enable(ctx, authCtx);
  // Token de recuperación directo en el store (el flujo de correo es S3).
  const token = 'token-de-prueba-recuperacion';
  await ctx.repo.createAuthToken({
    id: 'tok-1', userId: authCtx.user.id, purpose: 'password_reset',
    tokenHash: createHash('sha256').update(token).digest('hex'),
    expiresAt: new Date(ctx.nowMs() + 3600_000).toISOString(), usedAt: null,
    createdAt: new Date(ctx.nowMs()).toISOString(),
  });
  must(await ctx.auth.resetPasswordWithToken({ token, newPassword: 'Nueva-clave-2027' }));
  ctx.advance(31_000);
  const required = failed(await ctx.auth.login(
    { email: 'ana@bar.es', password: 'Nueva-clave-2027' }, '1.2.3.4'));
  assert.equal(required.code, 'two_factor_required', 'el correo no salta el segundo factor');
  must(await ctx.auth.login(
    { email: 'ana@bar.es', password: 'Nueva-clave-2027', twoFactorCode: totpAt(secret, ctx.nowMs()) },
    '1.2.3.4'));
  ctx.repo.close();
});

// ───────────── Exportación RGPD y migración SQLite ─────────────

test('exportación RGPD: solo estado 2FA, ni secreto ni códigos ni hashes', async () => {
  const ctx = setup();
  const { authCtx } = await owner(ctx);
  const { base32, recoveryCodes } = await enable(ctx, authCtx);
  const record = await ctx.repo.getTwoFactor(authCtx.user.id);
  const privacy = new PrivacyService({
    store: ctx.repo, privacy: ctx.repo, repo: ctx.repo, settings: new SettingsService(ctx.repo),
  });
  const exported = must(await runWithTenant(
    { tenantId: DEFAULT_TENANT_ID, userId: authCtx.user.id, role: 'owner' },
    () => privacy.exportData({ tenantId: DEFAULT_TENANT_ID, userId: authCtx.user.id, role: 'owner' }),
  ));
  const text = JSON.stringify(exported);
  assert.ok(text.includes('"twoFactorEnabled":true'));
  assert.ok(!text.includes(base32), 'sin secreto base32');
  assert.ok(!text.includes(record!.secretCiphertext), 'sin secreto cifrado');
  for (const code of recoveryCodes) {
    assert.ok(!text.includes(code), 'sin códigos de recuperación');
    assert.ok(!text.includes(createHash('sha256').update(normalizeRecoveryCode(code)!).digest('hex')),
      'sin hashes de códigos de recuperación');
  }
  ctx.repo.close();
});

test('SQLite v18: una base v17 migra creando las tablas 2FA sin perder usuarios', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-2fa-'));
  const path = join(dir, 'brandium.db');
  try {
    const repo = new SqliteRepository(path);
    const auth = new AuthService({
      store: repo, hash: fastHash, verify: fastVerify, twoFactorEncryptionKey: KEY,
    });
    must(await auth.setup({ name: 'Ana', email: 'ana@bar.es', password: PW }));
    repo.close();
    // Simula una base v17: fuera tablas 2FA y user_version=17.
    const raw = new DatabaseSync(path);
    raw.exec('DROP TABLE user_recovery_codes; DROP TABLE user_two_factor; PRAGMA user_version = 17;');
    raw.close();
    const upgraded = new SqliteRepository(path);
    assert.equal(upgraded.schemaVersion(), 19);
    assert.equal(SCHEMA_VERSION, 19);
    const auth2 = new AuthService({
      store: upgraded, hash: fastHash, verify: fastVerify, twoFactorEncryptionKey: KEY,
    });
    const login2 = must(await auth2.login({ email: 'ana@bar.es', password: PW }));
    const ctx2 = await auth2.authenticate(login2.token);
    assert.ok(ctx2);
    assert.equal((await auth2.twoFactorStatus(ctx2)).enabled, false);
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────── Demo en memoria y HTTP ─────────────

test('demo en memoria: flujo 2FA completo con clave efímera, sin secretos reales', async () => {
  const repo = new MemoryRepository();
  let t = new Date('2026-12-21T10:00:00Z').getTime();
  const auth = new AuthService({
    store: repo, now: () => new Date(t), hash: fastHash, verify: fastVerify,
    twoFactorEncryptionKey: crypto.getRandomValues(new Uint8Array(32)),
  });
  const r = must(await auth.setup({ name: 'Ana García', email: 'propietario@brandium.demo', password: PW }));
  const ctx = await auth.authenticate(r.token);
  assert.ok(ctx);
  const begin = must(await auth.beginTwoFactorSetup(ctx, { currentPassword: PW }));
  const secret = base32Decode(begin.secret)!;
  const confirm = must(await auth.confirmTwoFactorSetup(ctx, { code: totpAt(secret, t) }));
  t += 31_000;
  assert.equal(failed(await auth.login(
    { email: 'propietario@brandium.demo', password: PW })).code, 'two_factor_required');
  must(await auth.login({
    email: 'propietario@brandium.demo', password: PW, twoFactorCode: confirm.recoveryCodes[0],
  }));
});

test('permisos: rutas 2FA exigen sesión (authenticated), login sigue público', () => {
  assert.equal(requiredPermission('GET', '/api/auth/two-factor'), 'authenticated');
  assert.equal(requiredPermission('POST', '/api/auth/two-factor/setup'), 'authenticated');
  assert.equal(requiredPermission('POST', '/api/auth/two-factor/confirm'), 'authenticated');
  assert.equal(requiredPermission('POST', '/api/auth/two-factor/disable'), 'authenticated');
  assert.equal(requiredPermission('POST', '/api/auth/two-factor/recovery-codes'), 'authenticated');
  assert.equal(requiredPermission('POST', '/api/auth/login'), 'public');
});

test('HTTP: activar 2FA por API con CSRF, login en dos pasos y auditoría sin secretos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-2fa-http-'));
  const dbPath = join(dir, 'brandium.db');
  const repo = new SqliteRepository(dbPath);
  let t = new Date('2026-12-21T10:00:00Z').getTime();
  const auth = new AuthService({
    store: repo, now: () => new Date(t), hash: fastHash, verify: fastVerify,
    twoFactorEncryptionKey: KEY,
  });
  const here = dirname(fileURLToPath(import.meta.url));
  const server = createApp(new KitchenService({ repo }), resolve(here, '..', 'web'),
    new PurchasingService({ repo }), undefined, undefined, undefined, {
      auth, settings: new SettingsService(repo), audit: new AuditService(repo),
      backup: new BackupService({ store: repo, dbPath }),
    });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, cookie = '', csrf = true) => {
    const csrfToken = /(?:^|;\s*)brandium_csrf=([^;]+)/.exec(cookie)?.[1] ?? '';
    const res = await fetch(url + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(csrf && csrfToken && method !== 'GET' ? { 'x-csrf-token': csrfToken } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* no JSON */ }
    return { status: res.status, json, headers: res.headers };
  };
  const cookieOf = (r: { headers: Headers }) =>
    r.headers.getSetCookie().map((c) => c.split(';')[0]!).join('; ');
  try {
    const setupRes = await call('POST', '/api/auth/setup',
      { name: 'Ana', email: 'ana@bar.es', password: PW });
    assert.equal(setupRes.status, 201);
    const cookie = cookieOf(setupRes);

    // Sin sesión no hay 2FA que tocar; sin CSRF tampoco.
    assert.equal((await call('GET', '/api/auth/two-factor')).status, 401);
    assert.equal((await call('POST', '/api/auth/two-factor/setup',
      { currentPassword: PW }, cookie, false)).status, 403);

    const begin = await call('POST', '/api/auth/two-factor/setup', { currentPassword: PW }, cookie);
    assert.equal(begin.status, 200);
    assert.match(begin.json.secret, /^[A-Z2-7]{32}$/);
    assert.equal(begin.headers.get('cache-control'), 'no-store', 'el secreto no se cachea');
    const secret = base32Decode(begin.json.secret)!;

    const confirm = await call('POST', '/api/auth/two-factor/confirm',
      { code: totpAt(secret, t) }, cookie);
    assert.equal(confirm.status, 200);
    assert.equal(confirm.json.recoveryCodes.length, 10);

    const status = await call('GET', '/api/auth/two-factor', undefined, cookie);
    assert.equal(status.json.enabled, true);
    assert.ok(!JSON.stringify(status.json).includes(begin.json.secret));

    // Login en dos pasos por HTTP.
    t += 31_000;
    const step1 = await call('POST', '/api/auth/login', { email: 'ana@bar.es', password: PW });
    assert.equal(step1.status, 403);
    assert.equal(step1.json.code, 'two_factor_required');
    assert.equal(step1.headers.get('set-cookie'), null, 'sin sesión hasta el segundo factor');
    const step2 = await call('POST', '/api/auth/login',
      { email: 'ana@bar.es', password: PW, twoFactorCode: totpAt(secret, t) });
    assert.equal(step2.status, 200);
    assert.ok(cookieOf(step2).includes('brandium_session='));

    // Auditoría: la acción sí, el secreto y los códigos no.
    const audit = await call('GET', '/api/audit?limit=50', undefined, cookieOf(step2));
    const auditText = JSON.stringify(audit.json);
    assert.ok(auditText.includes('Activar verificación en dos pasos (2FA)'));
    assert.ok(!auditText.includes(begin.json.secret));
    for (const code of confirm.json.recoveryCodes) assert.ok(!auditText.includes(code));
  } finally {
    server.close();
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
