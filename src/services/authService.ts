import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AccountsStore } from '../data/accountsStore.ts';
import { PASSWORD_MAX, PASSWORD_MIN, ROLES, type AuthTokenPurpose, type PublicUser, type RecoveryCodeRecord, type Role, type TwoFactorRecord, type UserRecord } from '../shared/accounts.ts';
import type { FieldErrors } from '../shared/types.ts';
import { dummyHash, hashPassword, needsRehash, verifyPassword } from './passwords.ts';
import { UnconfiguredMailer, type MailProvider } from './mailer.ts';
import { fail, ok, type ServiceResult } from './result.ts';
import { runWithTenant, tenantContext } from '../tenancy/context.ts';
import { DEFAULT_TENANT_ID } from '../shared/tenancy.ts';
import { TENANT_ROLES, type MembershipView, type Tenant, type TenantContext, type TenantRole } from '../shared/tenancy.ts';
import { TenantService } from './tenantService.ts';
import {
  base32Encode, decryptTotpSecret, encryptTotpSecret, generateRecoveryCodes,
  generateTotpSecret, normalizeRecoveryCode, otpauthUri, verifyTotp,
} from './totp.ts';

export const toTenantRole = (role: Role): TenantRole => (role === 'owner' ? 'owner' : role === 'manager' ? 'manager' : 'employee');

export interface AuthDeps {
  store: AccountsStore;
  now?: () => Date;
  /** Para pruebas/demo: más rápido que Argon2id real. */
  hash?: (p: string) => Promise<string>;
  verify?: (p: string, h: string) => Promise<boolean>;
  /** Proveedor de correo (S3). Sin él, el envío falla de forma explícita. */
  mailer?: MailProvider;
  /** Base pública para los enlaces de los correos, sin barra final. */
  appBaseUrl?: string;
  /** Registro de errores de envío (nunca recibe tokens ni enlaces). */
  logError?: (msg: string) => void;
  /** Límites del plan (S4): se inyectan desde facturación; sin ellos no se limita nada. */
  assertCanAddMember?: (
    tenantId: string,
    opts?: { countPendingInvitations?: boolean },
  ) => Promise<ServiceResult<{ ok: true }>>;
  assertCanCreateLocation?: (userId: string) => Promise<ServiceResult<{ ok: true }>>;
  /**
   * Clave AES-256 que cifra los secretos TOTP en reposo (32 bytes, del entorno:
   * BRANDIUM_2FA_ENCRYPTION_KEY). Sin ella el 2FA no se puede activar ni
   * verificar por TOTP (los códigos de recuperación sí funcionan); nunca se
   * guarda en la base de datos. Ver docs/AUTH.md.
   */
  twoFactorEncryptionKey?: Uint8Array | null;
}

export interface AuthContext {
  user: PublicUser;
  sessionId: string;
  /** Empresa activa validada contra las membresías, y rol del usuario en ella. */
  tenant: Tenant;
  tenantRole: TenantRole;
  memberships: MembershipView[];
}

export interface SessionView {
  /** SHA-256 del token (nunca el token): sirve para revocar esa sesión. */
  id: string;
  current: boolean;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  activeTenantId: string | null;
}

export const toLegacyRole = (role: TenantRole): Role =>
  role === 'owner' ? 'owner' : role === 'employee' ? 'viewer' : 'manager';

const SESSION_IDLE_MS = 12 * 60 * 60 * 1000; // caduca tras 12 h sin actividad
const SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000; // y como mucho a los 7 días
const TOUCH_EVERY_MS = 60 * 1000;
const MAX_FAILURES = 5;
const LOCK_WINDOW_MS = 15 * 60 * 1000;
const VERIFY_TOKEN_MS = 24 * 60 * 60 * 1000; // enlace de verificación: 24 h
const RESET_TOKEN_MS = 60 * 60 * 1000; // enlace de recuperación: 1 h
const HOUR_MS = 60 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const TWO_FACTOR_PENDING_MS = 15 * 60 * 1000; // la activación pendiente caduca a los 15 min

const GENERIC_MAIL_RESPONSE = 'Si el correo está registrado, te llegará un mensaje con las instrucciones. Revisa también la carpeta de spam.';

export const toPublic = (u: UserRecord): PublicUser => ({
  id: u.id, email: u.email, name: u.name, role: u.role, active: u.active,
  emailVerified: u.emailVerifiedAt !== null, emailVerifiedAt: u.emailVerifiedAt,
  createdAt: u.createdAt, lastLoginAt: u.lastLoginAt,
});

const sha = (token: string): string => createHash('sha256').update(token).digest('hex');

export function validatePassword(password: unknown, email: string, errors: FieldErrors, key = 'password'): string {
  if (typeof password !== 'string' || password === '') {
    errors[key] = 'La contraseña es obligatoria';
    return '';
  }
  if (password.length < PASSWORD_MIN) errors[key] = `La contraseña debe tener al menos ${PASSWORD_MIN} caracteres`;
  else if (password.length > PASSWORD_MAX) errors[key] = `La contraseña no puede superar ${PASSWORD_MAX} caracteres`;
  else if (/^\s+$/.test(password)) errors[key] = 'La contraseña no puede ser solo espacios';
  else if (email && password.toLowerCase().includes(email.split('@')[0]!.toLowerCase()) && email.split('@')[0]!.length >= 4) errors[key] = 'La contraseña no puede contener tu correo';
  else if (new Set(password).size < 4) errors[key] = 'La contraseña es demasiado repetitiva';
  return password;
}

/** Estado del 2FA para Mi cuenta: metadatos, nunca el secreto ni los códigos. */
export interface TwoFactorStatus {
  enabled: boolean;
  /** Hay una activación empezada sin confirmar (y sin caducar). */
  pending: boolean;
  /** El servidor tiene clave de cifrado: sin ella no se puede activar. */
  configured: boolean;
  confirmedAt: string | null;
  recoveryCodesRemaining: number;
}

type LoginResult = ServiceResult<{ token: string; user: PublicUser; maxAgeSec: number; tenant: Tenant | null; memberships: MembershipView[] }>;

export class AuthService {
  private readonly store: AccountsStore;
  private readonly now: () => Date;
  private readonly hash: (p: string) => Promise<string>;
  private readonly verify: (p: string, h: string) => Promise<boolean>;
  private readonly mailer: MailProvider;
  private readonly appBaseUrl: string;
  private readonly logError: (msg: string) => void;
  readonly tenants: TenantService;
  private readonly assertCanAddMember: AuthDeps['assertCanAddMember'];
  private readonly twoFactorKey: Uint8Array | null;

  constructor(deps: AuthDeps) {
    this.store = deps.store;
    this.tenants = new TenantService({
      store: deps.store,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.assertCanAddMember ? { assertCanAddMember: deps.assertCanAddMember } : {}),
      ...(deps.assertCanCreateLocation ? { assertCanCreateLocation: deps.assertCanCreateLocation } : {}),
    });
    this.assertCanAddMember = deps.assertCanAddMember;
    this.now = deps.now ?? (() => new Date());
    this.hash = deps.hash ?? hashPassword;
    this.verify = deps.verify ?? verifyPassword;
    this.mailer = deps.mailer ?? new UnconfiguredMailer();
    this.appBaseUrl = (deps.appBaseUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
    this.logError = deps.logError ?? ((msg) => console.error(msg));
    this.twoFactorKey = deps.twoFactorEncryptionKey ?? null;
  }

  async setupRequired(): Promise<boolean> {
    return (await this.store.countUsers()) === 0;
  }

  // ───── Límites persistentes (auth_events) ─────
  // Las claves se guardan hasheadas: la base no contiene correos ni IPs en claro,
  // y el límite sobrevive a reinicios y vale para todas las instancias que compartan BD.

  private eventKey(kind: string, ...parts: string[]): string {
    return sha(`${kind}:${parts.map((p) => p.trim().toLowerCase()).join('|')}`);
  }

  private async countEvents(kind: string, windowMs: number, ...parts: string[]): Promise<number> {
    const since = new Date(this.now().getTime() - windowMs).toISOString();
    return this.store.countAuthEvents(this.eventKey(kind, ...parts), since);
  }

  private async recordEvent(kind: string, ...parts: string[]): Promise<void> {
    await this.store.recordAuthEvent(this.eventKey(kind, ...parts), this.now().toISOString());
  }

  /** Limpieza ocasional de eventos viejos (las ventanas usadas son de 15 min a 1 h). */
  private async pruneEvents(): Promise<void> {
    await this.store.pruneAuthEvents(new Date(this.now().getTime() - 24 * HOUR_MS).toISOString());
  }

  // ───── Alta del primer propietario ─────

  async setup(input: unknown, ip = ''): Promise<LoginResult> {
    if (!(await this.setupRequired())) return fail(409, 'La aplicación ya está configurada. Inicia sesión.');
    const v = this.validateNewUser(input, false);
    if (!v.ok) return fail(400, 'Revisa los datos', { errors: v.errors });
    // El primer propietario nace verificado y en la empresa histórica (la única que existe en una instalación nueva).
    const user = await runWithTenant({ tenantId: DEFAULT_TENANT_ID, userId: null, role: 'owner' },
      () => this.insertUser({ ...v.value, role: 'owner' }, { verified: true }));
    if (!user.ok) return user;
    void ip;
    return this.enter(user.value);
  }

  // ───── Registro público (S3) ─────

  /**
   * Registro con verificación de correo. Dos caminos, y solo dos:
   *  · `companyName`: crea una empresa nueva y el usuario es su propietario.
   *  · `invitationToken`: se une a la empresa de la invitación con el rol invitado
   *    (el correo debe coincidir; cualquier `role` que mande el cliente se ignora).
   * Sin empresa ni invitación no hay acceso: nadie entra sin autorización.
   * No se abre sesión hasta verificar el correo (enlace de 24 h, un solo uso).
   */
  async register(input: unknown, ip = ''): Promise<ServiceResult<{ verificationRequired: true; email: string; mailSent: boolean }>> {
    const v = this.validateNewUser(input, false);
    if (!v.ok) return fail(400, 'Revisa los datos', { errors: v.errors });
    const raw = input as Record<string, unknown>;
    const companyName = typeof raw.companyName === 'string' ? raw.companyName.trim() : '';
    const invitationToken = typeof raw.invitationToken === 'string' ? raw.invitationToken.trim() : '';
    const errors: FieldErrors = {};
    if (companyName && invitationToken) errors.companyName = 'Elige una opción: crear tu empresa o usar un código de invitación';
    else if (!companyName && !invitationToken) errors.companyName = 'Escribe el nombre de tu empresa o usa un código de invitación';
    else if (companyName.length > 120) errors.companyName = 'El nombre de la empresa no puede superar 120 caracteres';
    else if (invitationToken.length > 200) errors.invitationToken = 'El código de invitación no es válido';
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });

    // Límite de registros: 5/hora por correo+IP y 10/hora por IP.
    if ((await this.countEvents('register', HOUR_MS, v.value.email, ip)) >= 5
      || (await this.countEvents('register-ip', HOUR_MS, ip)) >= 10) {
      return fail(429, 'Demasiados registros desde esta conexión. Espera un rato antes de volver a probar.');
    }
    await this.recordEvent('register', v.value.email, ip);
    await this.recordEvent('register-ip', ip);
    await this.pruneEvents();

    if (await this.store.findUserByEmail(v.value.email)) {
      return fail(409, 'Ya existe una cuenta con ese correo. Inicia sesión o recupera tu contraseña.',
        { errors: { email: 'Ya existe una cuenta con ese correo' } });
    }

    let tenantRole: TenantRole = 'owner';
    let invitation: Awaited<ReturnType<AccountsStore['getInvitationByTokenHash']>> = null;
    if (invitationToken) {
      invitation = await this.store.getInvitationByTokenHash(sha(invitationToken));
      const invalid = !invitation || invitation.status !== 'pending'
        || new Date(invitation.expiresAt) <= this.now()
        || invitation.email.toLowerCase() !== v.value.email.toLowerCase();
      if (invalid) {
        if (invitation && invitation.status === 'pending' && new Date(invitation.expiresAt) <= this.now()) {
          await this.store.updateInvitation({ ...invitation, status: 'expired', updatedAt: this.now().toISOString() });
        }
        // Mensaje único: no se revela si el código existe, caducó o es para otro correo.
        return fail(400, 'Revisa los datos', { errors: { invitationToken: 'El código de invitación no es válido o ha caducado' } });
      }
      tenantRole = invitation!.role; // invalid ya descartó el null
    }

    const now = this.now().toISOString();
    const user: UserRecord = {
      id: randomUUID(), email: v.value.email, name: v.value.name, role: toLegacyRole(tenantRole),
      passwordHash: await this.hash(v.value.password), active: true, emailVerifiedAt: null,
      createdAt: now, updatedAt: now, lastLoginAt: null,
    };

    if (invitation) {
      await this.store.createUser(user, { skipMembership: true });
      await this.store.upsertMembership({
        tenantId: invitation.tenantId, userId: user.id, role: invitation.role, createdAt: now, updatedAt: now,
      });
      await this.store.updateInvitation({ ...invitation, status: 'accepted', acceptedAt: now, updatedAt: now });
    } else {
      // Empresa primero: si el alta del usuario fallara, queda una empresa vacía sin
      // miembros (invisible), no un usuario sin empresa que no puede reintentar.
      const tenant: Tenant = {
        id: randomUUID(), name: companyName, legalName: null, status: 'active', config: {},
        createdAt: now, updatedAt: now,
      };
      await this.store.createTenant(tenant);
      await this.store.createUser(user, { skipMembership: true });
      await this.store.upsertMembership({
        tenantId: tenant.id, userId: user.id, role: 'owner', createdAt: now, updatedAt: now,
      });
      await runWithTenant({ tenantId: tenant.id, userId: user.id, role: 'owner' },
        () => this.store.setSettings({ businessName: companyName }, now));
    }

    const mailSent = await this.sendVerificationMail(user);
    return ok({ verificationRequired: true as const, email: user.email, mailSent });
  }

  /** Crea el token de verificación (invalidando los anteriores) y envía el correo. */
  private async sendVerificationMail(user: UserRecord): Promise<boolean> {
    const token = await this.issueAuthToken(user.id, 'verify_email', VERIFY_TOKEN_MS);
    const link = `${this.appBaseUrl}/#/verify-email?token=${token}`;
    try {
      await this.mailer.send({
        to: user.email,
        subject: 'Verifica tu correo en Brandium',
        text: `Hola, ${user.name}:\n\nConfirma tu correo para activar tu cuenta de Brandium abriendo este enlace (caduca en 24 horas y solo puede usarse una vez):\n\n${link}\n\nSi no has creado esta cuenta, ignora este mensaje.`,
      });
      return true;
    } catch (err) {
      // El registro ya existe; el usuario puede pedir otro enlace. Nunca se registra el token.
      this.logError(`[correo] No se pudo enviar la verificación (${this.mailer.name}): ${err instanceof Error ? err.message : 'error'}`);
      return false;
    }
  }

  private async issueAuthToken(userId: string, purpose: AuthTokenPurpose, ttlMs: number): Promise<string> {
    const now = this.now();
    // Solo el enlace más reciente vale: los anteriores se invalidan.
    await this.store.invalidateAuthTokens(userId, purpose, now.toISOString());
    const token = randomBytes(32).toString('base64url');
    await this.store.createAuthToken({
      id: randomUUID(), userId, purpose, tokenHash: sha(token),
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(), usedAt: null, createdAt: now.toISOString(),
    });
    return token;
  }

  /** Busca un token utilizable o null (inexistente, de otro uso, usado o caducado: mismo resultado). */
  private async findUsableToken(rawToken: unknown, purpose: AuthTokenPurpose) {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token || token.length > 200) return null;
    const record = await this.store.getAuthTokenByHash(sha(token));
    if (!record || record.purpose !== purpose || record.usedAt || new Date(record.expiresAt) <= this.now()) return null;
    return record;
  }

  async verifyEmail(input: unknown): Promise<ServiceResult<{ ok: true; emailVerified: true }>> {
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const record = await this.findUsableToken(raw.token, 'verify_email');
    if (!record) return fail(400, 'El enlace no es válido o ha caducado. Pide uno nuevo.', { code: 'invalid_token' });
    if (!(await this.store.consumeAuthToken(record.id, this.now().toISOString()))) {
      return fail(400, 'El enlace no es válido o ha caducado. Pide uno nuevo.', { code: 'invalid_token' });
    }
    const user = await this.store.getUser(record.userId);
    if (!user) return fail(400, 'El enlace no es válido o ha caducado. Pide uno nuevo.', { code: 'invalid_token' });
    const now = this.now().toISOString();
    if (!user.emailVerifiedAt) await this.store.updateUser({ ...user, emailVerifiedAt: now, updatedAt: now });
    await this.store.invalidateAuthTokens(user.id, 'verify_email', now, record.id);
    return ok({ ok: true as const, emailVerified: true as const });
  }

  /** Reenvío de verificación: respuesta genérica siempre, exista o no la cuenta. */
  async resendVerification(input: unknown, ip = ''): Promise<ServiceResult<{ ok: true; message: string }>> {
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const email = typeof raw.email === 'string' ? raw.email.trim() : '';
    const limited = (await this.countEvents('resend', HOUR_MS, email, ip)) >= 3
      || (await this.countEvents('resend-ip', HOUR_MS, ip)) >= 10;
    await this.recordEvent('resend', email, ip);
    await this.recordEvent('resend-ip', ip);
    await this.pruneEvents();
    if (!limited && email && EMAIL_PATTERN.test(email)) {
      const user = await this.store.findUserByEmail(email);
      if (user && user.active && !user.emailVerifiedAt) await this.sendVerificationMail(user);
    }
    return ok({ ok: true as const, message: GENERIC_MAIL_RESPONSE });
  }

  // ───── Recuperación de contraseña ─────

  /** Solicitud de recuperación: respuesta genérica siempre, exista o no la cuenta. */
  async requestPasswordReset(input: unknown, ip = ''): Promise<ServiceResult<{ ok: true; message: string }>> {
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const email = typeof raw.email === 'string' ? raw.email.trim() : '';
    const limited = (await this.countEvents('reset', HOUR_MS, email, ip)) >= 3
      || (await this.countEvents('reset-ip', HOUR_MS, ip)) >= 10;
    await this.recordEvent('reset', email, ip);
    await this.recordEvent('reset-ip', ip);
    await this.pruneEvents();
    if (!limited && email && EMAIL_PATTERN.test(email)) {
      const user = await this.store.findUserByEmail(email);
      if (user && user.active) {
        const token = await this.issueAuthToken(user.id, 'password_reset', RESET_TOKEN_MS);
        const link = `${this.appBaseUrl}/#/reset-password?token=${token}`;
        try {
          await this.mailer.send({
            to: user.email,
            subject: 'Restablece tu contraseña de Brandium',
            text: `Hola, ${user.name}:\n\nAbre este enlace para elegir una contraseña nueva (caduca en 1 hora y solo puede usarse una vez):\n\n${link}\n\nSi no has pedido este cambio, ignora este mensaje: tu contraseña seguirá siendo la misma.`,
          });
        } catch (err) {
          this.logError(`[correo] No se pudo enviar la recuperación (${this.mailer.name}): ${err instanceof Error ? err.message : 'error'}`);
        }
      }
    }
    return ok({ ok: true as const, message: GENERIC_MAIL_RESPONSE });
  }

  async resetPasswordWithToken(input: unknown): Promise<ServiceResult<{ ok: true }>> {
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const record = await this.findUsableToken(raw.token, 'password_reset');
    if (!record) return fail(400, 'El enlace no es válido o ha caducado. Pide uno nuevo.', { code: 'invalid_token' });
    const user = await this.store.getUser(record.userId);
    if (!user || !user.active) return fail(400, 'El enlace no es válido o ha caducado. Pide uno nuevo.', { code: 'invalid_token' });
    // La contraseña se valida ANTES de consumir el token: una débil no quema el enlace.
    const errors: FieldErrors = {};
    const password = validatePassword(raw.newPassword ?? raw.password, user.email, errors, 'newPassword');
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });
    if (!(await this.store.consumeAuthToken(record.id, this.now().toISOString()))) {
      return fail(400, 'El enlace no es válido o ha caducado. Pide uno nuevo.', { code: 'invalid_token' });
    }
    const now = this.now().toISOString();
    await this.store.updateUser({
      ...user, passwordHash: await this.hash(password), updatedAt: now,
      // Usar el enlace demuestra el control del correo: la cuenta queda verificada.
      emailVerifiedAt: user.emailVerifiedAt ?? now,
    });
    // Todas las sesiones se cierran y ningún otro enlace de recuperación/verificación vale ya.
    await this.store.deleteUserSessions(user.id);
    await this.store.invalidateAuthTokens(user.id, 'password_reset', now, record.id);
    await this.store.invalidateAuthTokens(user.id, 'verify_email', now);
    return ok({ ok: true as const });
  }

  // ───── Inicio y cierre de sesión ─────

  async login(input: unknown, ip = '', presentedToken: string | null = null): Promise<LoginResult> {
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const email = typeof raw.email === 'string' ? raw.email.trim() : '';
    const password = typeof raw.password === 'string' ? raw.password : '';
    if (!email || !password || password.length > PASSWORD_MAX) return fail(400, 'Escribe tu correo y tu contraseña');

    // Bloqueo persistente: 5 fallos por correo+IP o 20 por IP en 15 minutos.
    if ((await this.countEvents('login-fail', LOCK_WINDOW_MS, email, ip)) >= MAX_FAILURES
      || (await this.countEvents('login-fail-ip', LOCK_WINDOW_MS, ip)) >= MAX_FAILURES * 4) {
      return fail(429, 'Demasiados intentos fallidos. Espera unos minutos antes de volver a probar.');
    }

    const user = await this.store.findUserByEmail(email);
    const valid = user ? await this.verify(password, user.passwordHash) : (await this.verify(password, await dummyHash()), false);
    if (!user || !valid || !user.active) {
      await this.recordEvent('login-fail', email, ip);
      await this.recordEvent('login-fail-ip', ip);
      // Mismo mensaje para "no existe", "contraseña incorrecta" y "desactivado": no revela qué cuentas hay.
      return fail(401, 'Correo o contraseña incorrectos');
    }
    if (!user.emailVerifiedAt) {
      // Solo tras la contraseña correcta se revela que falta verificar. Cuenta como
      // intento para el límite: adivinar contraseñas de cuentas sin verificar también se frena.
      await this.recordEvent('login-fail', email, ip);
      await this.recordEvent('login-fail-ip', ip);
      return fail(403, 'Verifica tu correo antes de entrar. Te enviamos un enlace al registrarte; puedes pedir otro.',
        { code: 'email_unverified' });
    }
    // Segundo factor (2FA TOTP): solo tras la contraseña correcta se revela
    // que la cuenta lo tiene activado, igual que el correo sin verificar.
    // Sin código no se abre sesión ni cuenta como fallo (es el flujo normal);
    // con código incorrecto sí cuenta para el mismo límite de login.
    const twoFactor = await this.store.getTwoFactor(user.id);
    if (twoFactor?.status === 'enabled') {
      const code = typeof raw.twoFactorCode === 'string' ? raw.twoFactorCode.trim() : '';
      if (!code) {
        return fail(403, 'Introduce el código de verificación de tu aplicación de autenticación o un código de recuperación.',
          { code: 'two_factor_required' });
      }
      const verdict = await this.verifySecondFactor(user.id, twoFactor, code);
      if (verdict === 'unavailable') {
        return fail(503, 'La verificación con la aplicación de autenticación no está disponible ahora mismo. '
          + 'Entra con un código de recuperación o inténtalo más tarde.', { code: 'two_factor_unavailable' });
      }
      if (verdict !== 'ok') {
        await this.recordEvent('login-fail', email, ip);
        await this.recordEvent('login-fail-ip', ip);
        return fail(401, 'El código de verificación no es correcto', { code: 'two_factor_invalid' });
      }
    }
    await this.store.clearAuthEvents(this.eventKey('login-fail', email, ip));
    // Rotación: la sesión que trajera la petición deja de valer al entrar.
    if (presentedToken) await this.store.deleteSession(sha(presentedToken));
    // Re-hash transparente: hashes scrypt heredados (o Argon2id con parámetros
    // antiguos) se sustituyen ahora que la contraseña en claro está disponible.
    const upgraded = needsRehash(user.passwordHash) ? { passwordHash: await this.hash(password) } : {};
    return this.enter({ ...user, ...upgraded });
  }

  /** Abre sesión para un usuario ya autenticado/verificado y devuelve su contexto inicial. */
  private async enter(user: UserRecord): Promise<LoginResult> {
    await this.store.deleteExpiredSessions(this.now().toISOString());
    const updated = { ...user, lastLoginAt: this.now().toISOString() };
    await this.store.updateUser(updated);
    const active = await this.tenants.resolveActive(user.id, null);
    const session = await this.openSession(user.id, active?.tenant.id ?? null);
    return ok({
      ...session,
      user: { ...toPublic(updated), ...(active ? { role: toLegacyRole(active.role), tenantRole: active.role } : {}) },
      tenant: active?.tenant ?? null,
      memberships: await this.tenants.listMine(user.id),
    });
  }

  private async openSession(userId: string, activeTenantId: string | null = null): Promise<{ token: string; maxAgeSec: number }> {
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    await this.store.createSession({
      id: sha(token), userId, activeTenantId, createdAt: now.toISOString(), lastSeenAt: now.toISOString(), expiresAt: new Date(now.getTime() + SESSION_IDLE_MS).toISOString(),
    });
    return { token, maxAgeSec: SESSION_IDLE_MS / 1000 };
  }

  /** Verificación de identidad para acciones sensibles (S6: eliminación de cuenta). */
  async confirmPassword(userId: string, password: string): Promise<boolean> {
    if (!password || password.length > PASSWORD_MAX) return false;
    const user = await this.store.getUser(userId);
    if (!user || !user.active) return false;
    return this.verify(password, user.passwordHash);
  }

  async logout(token: string | null): Promise<void> {
    if (token) await this.store.deleteSession(sha(token));
  }

  /** Cierra todas las sesiones del usuario, incluida la actual. */
  async logoutAll(userId: string): Promise<ServiceResult<{ ok: true }>> {
    await this.store.deleteUserSessions(userId);
    return ok({ ok: true as const });
  }

  async listSessions(ctx: AuthContext): Promise<SessionView[]> {
    const sessions = await this.store.listUserSessions(ctx.user.id);
    return sessions.map((s) => ({
      id: s.id, current: s.id === ctx.sessionId, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt,
      expiresAt: s.expiresAt, activeTenantId: s.activeTenantId ?? null,
    }));
  }

  /** Revoca una sesión propia. Una ajena o inexistente: 404, sin revelar de quién es. */
  async revokeSession(ctx: AuthContext, sessionId: string): Promise<ServiceResult<{ ok: true; revokedCurrent: boolean }>> {
    const own = await this.store.listUserSessions(ctx.user.id);
    if (!own.some((s) => s.id === sessionId)) return fail(404, 'Sesión no encontrada');
    await this.store.deleteSession(sessionId);
    return ok({ ok: true as const, revokedCurrent: sessionId === ctx.sessionId });
  }

  /** Devuelve el usuario de la sesión, o null si no hay sesión válida (caducada, usuario desactivado…). */
  async authenticate(token: string | null): Promise<AuthContext | null> {
    if (!token || token.length > 200) return null;
    const id = sha(token);
    const session = await this.store.getSession(id);
    if (!session) return null;
    const now = this.now();
    const absolute = new Date(session.createdAt).getTime() + SESSION_MAX_MS;
    if (new Date(session.expiresAt) <= now || absolute <= now.getTime()) {
      await this.store.deleteSession(id);
      return null;
    }
    const user = await this.store.getUser(session.userId);
    if (!user || !user.active || !user.emailVerifiedAt) {
      await this.store.deleteSession(id);
      return null;
    }
    if (now.getTime() - new Date(session.lastSeenAt).getTime() > TOUCH_EVERY_MS) {
      const next = Math.min(now.getTime() + SESSION_IDLE_MS, absolute);
      await this.store.touchSession(id, now.toISOString(), new Date(next).toISOString());
    }
    // Empresa activa: se revalida contra las membresías en CADA petición. Si la guardada ya no
    // vale (retirado, suspendida), se cae a otra empresa activa; sin ninguna, no hay acceso.
    const memberships = await this.tenants.listMine(user.id);
    const active = await this.tenants.resolveActive(user.id, session.activeTenantId ?? null);
    if (!active) return null;
    if (session.activeTenantId !== active.tenant.id) await this.store.setSessionTenant(id, active.tenant.id);
    return {
      user: { ...toPublic(user), role: toLegacyRole(active.role), tenantRole: active.role },
      sessionId: id,
      tenant: active.tenant,
      tenantRole: active.role,
      memberships,
    };
  }

  // ───── Usuarios (gestión por el propietario) ─────

  private validateNewUser(input: unknown, withRole: boolean): { ok: true; value: { name: string; email: string; password: string; role: Role } } | { ok: false; errors: FieldErrors } {
    const errors: FieldErrors = {};
    const raw = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
    if (!raw) return { ok: false, errors: { _: 'Datos no válidos' } };
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) errors.name = 'El nombre es obligatorio';
    else if (name.length > 80) errors.name = 'El nombre no puede superar 80 caracteres';
    const email = typeof raw.email === 'string' ? raw.email.trim() : '';
    if (!email) errors.email = 'El correo es obligatorio';
    else if (email.length > 160 || !EMAIL_PATTERN.test(email)) errors.email = 'El correo no es válido';
    const password = validatePassword(raw.password, email, errors);
    let role: Role = 'owner';
    if (withRole) {
      const value = raw.role;
      if (typeof value !== 'string' || (!(ROLES as readonly string[]).includes(value) && !(TENANT_ROLES as readonly string[]).includes(value))) {
        errors.role = 'El rol no es válido';
      } else if (value === 'admin') role = 'manager';
      else if (value === 'employee') role = 'viewer';
      else role = value as Role;
    }
    if (Object.keys(errors).length) return { ok: false, errors };
    return { ok: true, value: { name, email, password, role } };
  }

  private async insertUser(
    v: { name: string; email: string; password: string; role: Role },
    opts: { verified?: boolean } = {},
  ): Promise<ServiceResult<UserRecord>> {
    if (await this.store.findUserByEmail(v.email)) return fail(409, 'Ya existe un usuario con ese correo', { errors: { email: 'Ya existe un usuario con ese correo' } });
    const now = this.now().toISOString();
    const user: UserRecord = {
      id: randomUUID(), email: v.email, name: v.name, role: v.role, passwordHash: await this.hash(v.password),
      active: true, emailVerifiedAt: opts.verified ? now : null, createdAt: now, updatedAt: now, lastLoginAt: null,
    };
    await this.store.createUser(user);
    return ok(user);
  }

  async listUsers(): Promise<PublicUser[]> {
    const users = await this.store.listUsers();
    const members = await this.store.listMembers(tenantContext().tenantId);
    const roleByUser = new Map(members.map((m) => [m.userId, m.role]));
    return users.map((u) => {
      const tenantRole = roleByUser.get(u.id);
      return { ...toPublic(u), ...(tenantRole ? { role: toLegacyRole(tenantRole), tenantRole } : {}) };
    });
  }

  async createUser(input: unknown, ctx?: TenantContext): Promise<ServiceResult<PublicUser>> {
    const v = this.validateNewUser(input, true);
    if (!v.ok) return fail(400, 'Revisa los datos', { errors: v.errors });
    // Solo el propietario puede crear otro propietario o un administrador.
    const rawRole = (input as Record<string, unknown>).role;
    const tenantRole: TenantRole = rawRole === 'admin' ? 'admin' : toTenantRole(v.value.role);
    if (ctx && ctx.role !== 'owner' && (tenantRole === 'owner' || tenantRole === 'admin')) {
      return fail(403, 'Solo el propietario puede crear propietarios o administradores');
    }
    if (ctx && this.assertCanAddMember) {
      const limit = await this.assertCanAddMember(ctx.tenantId);
      if (!limit.ok) return limit;
    }
    // Alta por un administrador de la empresa: la cuenta nace verificada (la crea
    // alguien con permiso y le entrega la contraseña; no hay correo que verificar).
    const r = await this.insertUser(v.value, { verified: true });
    if (!r.ok) return r;
    // insertUser ya creó la membresía con el rol heredado; se ajusta al rol de empresa exacto.
    const tenantId = ctx?.tenantId ?? tenantContext().tenantId;
    const membership = await this.store.getMembership(tenantId, r.value.id);
    if (membership && membership.role !== tenantRole) {
      await this.store.upsertMembership({ ...membership, role: tenantRole, updatedAt: this.now().toISOString() });
    }
    return ok({ ...toPublic(r.value), tenantRole });
  }

  /** Cambia nombre, rol o estado. No permite dejar la aplicación sin propietario activo. */
  async updateUser(id: string, input: unknown, actorId: string): Promise<ServiceResult<PublicUser>> {
    const user = await this.store.getUser(id);
    if (!user) return fail(404, 'Usuario no encontrado');
    const raw = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
    if (!raw) return fail(400, 'Datos no válidos');
    const errors: FieldErrors = {};
    const next = { ...user };
    if (raw.name !== undefined) {
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      if (!name || name.length > 80) errors.name = 'El nombre es obligatorio (máximo 80 caracteres)';
      else next.name = name;
    }
    if (raw.role !== undefined) {
      const value = raw.role;
      if (typeof value !== 'string' || (!(ROLES as readonly string[]).includes(value) && !(TENANT_ROLES as readonly string[]).includes(value))) {
        errors.role = 'El rol no es válido';
      } else if (value === 'admin') next.role = 'manager';
      else if (value === 'employee') next.role = 'viewer';
      else next.role = value as Role;
    }
    if (raw.active !== undefined) {
      if (typeof raw.active !== 'boolean') errors.active = 'El estado no es válido';
      else next.active = raw.active;
    }
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });
    if (id === actorId && !next.active) return fail(409, 'No puedes desactivar tu propia cuenta');
    const losesOwner = user.role === 'owner' && user.active && (next.role !== 'owner' || !next.active);
    if (losesOwner && (await this.store.countActiveOwners()) <= 1) {
      return fail(409, 'Debe quedar al menos un propietario activo. Nombra antes a otro propietario.');
    }
    next.updatedAt = this.now().toISOString();
    await this.store.updateUser(next);
    // El rol en la empresa activa sigue al rol de la cuenta (la membresía manda en permisos).
    const ctx = tenantContext();
    const membership = await this.store.getMembership(ctx.tenantId, id);
    if (membership) {
      const exact: TenantRole = raw.role === 'admin' ? 'admin' : toTenantRole(next.role);
      await this.store.upsertMembership({ ...membership, role: exact, updatedAt: next.updatedAt });
    }
    // Un cambio de rol o una desactivación cierra sus sesiones: así el permiso nuevo se aplica ya.
    if (next.role !== user.role || !next.active) await this.store.deleteUserSessions(id);
    return ok(toPublic(next));
  }

  /** El propietario restablece la contraseña de otro usuario; sus sesiones se cierran. */
  async resetPassword(id: string, input: unknown): Promise<ServiceResult<{ ok: true }>> {
    const user = await this.store.getUser(id);
    if (!user) return fail(404, 'Usuario no encontrado');
    const errors: FieldErrors = {};
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const password = validatePassword(raw.password, user.email, errors);
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });
    const now = this.now().toISOString();
    await this.store.updateUser({ ...user, passwordHash: await this.hash(password), updatedAt: now });
    await this.store.deleteUserSessions(id);
    await this.store.invalidateAuthTokens(id, 'password_reset', now);
    return ok({ ok: true });
  }

  /**
   * Cambio de la propia contraseña: rota la sesión actual (token nuevo; el anterior
   * deja de valer) y cierra todas las demás.
   */
  async changeOwnPassword(ctx: AuthContext, input: unknown): Promise<ServiceResult<{ ok: true; token: string; maxAgeSec: number }>> {
    const user = await this.store.getUser(ctx.user.id);
    if (!user) return fail(404, 'Usuario no encontrado');
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const errors: FieldErrors = {};
    const current = typeof raw.currentPassword === 'string' ? raw.currentPassword : '';
    if (!current || !(await this.verify(current, user.passwordHash))) errors.currentPassword = 'La contraseña actual no es correcta';
    const password = validatePassword(raw.newPassword, user.email, errors, 'newPassword');
    if (!errors.newPassword && current && password === current) errors.newPassword = 'La contraseña nueva debe ser distinta de la actual';
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });
    const now = this.now().toISOString();
    await this.store.updateUser({ ...user, passwordHash: await this.hash(password), updatedAt: now });
    await this.store.invalidateAuthTokens(user.id, 'password_reset', now);
    const session = await this.openSession(user.id, ctx.tenant.id);
    await this.store.deleteUserSessions(user.id, sha(session.token)); // cierra la anterior y las demás
    return ok({ ok: true as const, ...session });
  }

  // ───── Verificación en dos pasos (2FA TOTP) ─────
  // Activación voluntaria por usuario. El secreto se muestra UNA vez (clave
  // manual + URI otpauth), se guarda solo cifrado y no afecta al login hasta
  // confirmarlo con un código válido. Activar y desactivar cierran las demás
  // sesiones (las abiertas antes del cambio podrían ser de un secuestro; la
  // actual acaba de demostrar contraseña y código). Cambiar/restablecer la
  // contraseña NO desactiva el 2FA: el correo comprometido no debe saltárselo.

  async twoFactorStatus(ctx: AuthContext): Promise<TwoFactorStatus> {
    const record = await this.store.getTwoFactor(ctx.user.id);
    const enabled = record?.status === 'enabled';
    return {
      enabled,
      pending: record?.status === 'pending'
        && !!record.pendingExpiresAt && new Date(record.pendingExpiresAt) > this.now(),
      configured: this.twoFactorKey !== null,
      confirmedAt: enabled ? record.confirmedAt : null,
      recoveryCodesRemaining: enabled ? await this.store.countUnusedRecoveryCodes(ctx.user.id) : 0,
    };
  }

  /** Límite de fallos en operaciones 2FA con sesión (confirmar/desactivar/regenerar). */
  private async twoFactorOpLimited(userId: string, ip: string): Promise<boolean> {
    return (await this.countEvents('two-factor-fail', LOCK_WINDOW_MS, userId, ip)) >= MAX_FAILURES;
  }

  private newRecoveryCodes(userId: string): { plain: string[]; records: RecoveryCodeRecord[] } {
    const plain = generateRecoveryCodes();
    const now = this.now().toISOString();
    return {
      plain,
      records: plain.map((code) => ({
        id: randomUUID(), userId, codeHash: sha(normalizeRecoveryCode(code)!),
        createdAt: now, usedAt: null,
      })),
    };
  }

  /**
   * Verifica el segundo factor de un 2FA ya activado: código TOTP de 6
   * dígitos (con anti-replay) o código de recuperación de un solo uso.
   * 'unavailable' = no se puede verificar el TOTP (sin clave de cifrado o
   * secreto indescifrable: clave rotada/perdida); el código de recuperación
   * sigue siendo la vía de entrada y no depende de esa clave.
   */
  private async verifySecondFactor(
    userId: string, record: TwoFactorRecord, code: string,
  ): Promise<'ok' | 'invalid' | 'unavailable'> {
    const compact = code.replace(/\s/g, '');
    if (/^\d{6}$/.test(compact)) {
      if (!this.twoFactorKey) {
        this.logError('[2fa] Código TOTP presentado pero falta BRANDIUM_2FA_ENCRYPTION_KEY');
        return 'unavailable';
      }
      const secret = decryptTotpSecret(this.twoFactorKey, userId, record.secretCiphertext);
      if (!secret) {
        this.logError('[2fa] El secreto TOTP guardado no descifra (¿clave de cifrado distinta?)');
        return 'unavailable';
      }
      const counter = verifyTotp(secret, compact, this.now().getTime());
      if (counter === null) return 'invalid';
      // Anti-replay atómico: el mismo código no vale dos veces, ni en dos
      // peticiones a la vez ni para otra operación (desactivar, regenerar).
      const marked = await this.store.markTotpCounterUsed(userId, counter, this.now().toISOString());
      return marked ? 'ok' : 'invalid';
    }
    const recovery = normalizeRecoveryCode(code);
    if (!recovery) return 'invalid';
    const consumed = await this.store.consumeRecoveryCode(userId, sha(recovery), this.now().toISOString());
    return consumed ? 'ok' : 'invalid';
  }

  /**
   * Empieza la activación: exige la contraseña actual (una sesión secuestrada
   * no debe poder enrolar el autenticador del atacante) y devuelve el secreto
   * una sola vez. Queda pendiente 15 minutos; empezar de nuevo sustituye el
   * secreto pendiente anterior. Con el 2FA ya activo hay que desactivarlo
   * antes (no se re-enrola por encima).
   */
  async beginTwoFactorSetup(
    ctx: AuthContext, input: unknown, ip = '',
  ): Promise<ServiceResult<{ secret: string; manualKey: string; otpauthUri: string; expiresAt: string }>> {
    const user = await this.store.getUser(ctx.user.id);
    if (!user) return fail(404, 'Usuario no encontrado');
    if (!this.twoFactorKey) {
      return fail(503, 'La verificación en dos pasos no está configurada en este servidor. '
        + 'Quien lo administra debe definir BRANDIUM_2FA_ENCRYPTION_KEY.', { code: 'two_factor_unconfigured' });
    }
    const existing = await this.store.getTwoFactor(user.id);
    if (existing?.status === 'enabled') {
      return fail(409, 'La verificación en dos pasos ya está activada. Desactívala antes de volver a configurarla.',
        { code: 'two_factor_already_enabled' });
    }
    if (await this.twoFactorOpLimited(user.id, ip)) {
      return fail(429, 'Demasiados intentos fallidos. Espera unos minutos antes de volver a probar.');
    }
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const password = typeof raw.currentPassword === 'string' ? raw.currentPassword : '';
    if (!password || password.length > PASSWORD_MAX || !(await this.verify(password, user.passwordHash))) {
      await this.recordEvent('two-factor-fail', user.id, ip);
      return fail(400, 'Revisa los datos', { errors: { currentPassword: 'La contraseña actual no es correcta' } });
    }
    const secret = generateTotpSecret();
    const secretBase32 = base32Encode(secret);
    const now = this.now();
    const expiresAt = new Date(now.getTime() + TWO_FACTOR_PENDING_MS).toISOString();
    await this.store.savePendingTwoFactor({
      userId: user.id,
      secretCiphertext: encryptTotpSecret(this.twoFactorKey, user.id, secret),
      status: 'pending', lastUsedCounter: null, pendingExpiresAt: expiresAt,
      createdAt: now.toISOString(), confirmedAt: null, updatedAt: now.toISOString(),
    });
    return ok({
      secret: secretBase32,
      manualKey: secretBase32.replace(/(.{4})/g, '$1 ').trim(),
      otpauthUri: otpauthUri(user.email, secretBase32),
      expiresAt,
    });
  }

  /**
   * Confirma la activación con un código TOTP válido del secreto pendiente.
   * Al activar se generan los códigos de recuperación (se muestran una vez;
   * en la base solo su hash) y se cierran las demás sesiones.
   */
  async confirmTwoFactorSetup(
    ctx: AuthContext, input: unknown, ip = '',
  ): Promise<ServiceResult<{ enabled: true; recoveryCodes: string[] }>> {
    const user = await this.store.getUser(ctx.user.id);
    if (!user) return fail(404, 'Usuario no encontrado');
    if (!this.twoFactorKey) {
      return fail(503, 'La verificación en dos pasos no está configurada en este servidor.',
        { code: 'two_factor_unconfigured' });
    }
    if (await this.twoFactorOpLimited(user.id, ip)) {
      return fail(429, 'Demasiados intentos fallidos. Espera unos minutos antes de volver a probar.');
    }
    const record = await this.store.getTwoFactor(user.id);
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const code = typeof raw.code === 'string' ? raw.code.replace(/\s/g, '') : '';
    const pendingValid = record?.status === 'pending' && record.pendingExpiresAt
      && new Date(record.pendingExpiresAt) > this.now();
    const secret = pendingValid ? decryptTotpSecret(this.twoFactorKey, user.id, record.secretCiphertext) : null;
    const counter = secret ? verifyTotp(secret, code, this.now().getTime()) : null;
    if (!pendingValid || counter === null) {
      await this.recordEvent('two-factor-fail', user.id, ip);
      // Mismo error si no hay pendiente, caducó o el código no vale.
      return fail(400, 'Revisa los datos', {
        errors: { code: 'El código no es válido o la activación ha caducado. Empieza de nuevo.' },
      });
    }
    const now = this.now().toISOString();
    const recovery = this.newRecoveryCodes(user.id);
    await this.store.activateTwoFactor({
      ...record, status: 'enabled', lastUsedCounter: counter,
      pendingExpiresAt: null, confirmedAt: now, updatedAt: now,
    }, recovery.records);
    await this.store.clearAuthEvents(this.eventKey('two-factor-fail', user.id, ip));
    // Las sesiones abiertas antes de activar el 2FA se cierran; esta se queda.
    await this.store.deleteUserSessions(user.id, ctx.sessionId);
    return ok({ enabled: true as const, recoveryCodes: recovery.plain });
  }

  /** Desactiva el 2FA: exige contraseña actual + código válido (TOTP o de recuperación). */
  async disableTwoFactor(
    ctx: AuthContext, input: unknown, ip = '',
  ): Promise<ServiceResult<{ ok: true }>> {
    const checked = await this.checkTwoFactorOperation(ctx, input, ip);
    if (!checked.ok) return checked;
    await this.store.disableTwoFactor(ctx.user.id);
    await this.store.clearAuthEvents(this.eventKey('two-factor-fail', ctx.user.id, ip));
    // Bajar la seguridad también cierra las demás sesiones; esta se queda.
    await this.store.deleteUserSessions(ctx.user.id, ctx.sessionId);
    return ok({ ok: true as const });
  }

  /** Regenera los códigos de recuperación invalidando todos los anteriores. */
  async regenerateRecoveryCodes(
    ctx: AuthContext, input: unknown, ip = '',
  ): Promise<ServiceResult<{ recoveryCodes: string[] }>> {
    const checked = await this.checkTwoFactorOperation(ctx, input, ip);
    if (!checked.ok) return checked;
    const recovery = this.newRecoveryCodes(ctx.user.id);
    await this.store.replaceRecoveryCodes(ctx.user.id, recovery.records);
    await this.store.clearAuthEvents(this.eventKey('two-factor-fail', ctx.user.id, ip));
    return ok({ recoveryCodes: recovery.plain });
  }

  /** Contraseña + código válidos para desactivar/regenerar, con límite de fallos. */
  private async checkTwoFactorOperation(
    ctx: AuthContext, input: unknown, ip: string,
  ): Promise<ServiceResult<{ ok: true }>> {
    const user = await this.store.getUser(ctx.user.id);
    if (!user) return fail(404, 'Usuario no encontrado');
    const record = await this.store.getTwoFactor(user.id);
    if (record?.status !== 'enabled') {
      return fail(409, 'La verificación en dos pasos no está activada.', { code: 'two_factor_not_enabled' });
    }
    if (await this.twoFactorOpLimited(user.id, ip)) {
      return fail(429, 'Demasiados intentos fallidos. Espera unos minutos antes de volver a probar.');
    }
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const password = typeof raw.currentPassword === 'string' ? raw.currentPassword : '';
    const code = typeof raw.code === 'string' ? raw.code.trim() : '';
    const errors: FieldErrors = {};
    if (!password || password.length > PASSWORD_MAX || !(await this.verify(password, user.passwordHash))) {
      errors.currentPassword = 'La contraseña actual no es correcta';
    }
    if (!code) errors.code = 'Introduce el código de verificación o un código de recuperación';
    if (Object.keys(errors).length) {
      await this.recordEvent('two-factor-fail', user.id, ip);
      return fail(400, 'Revisa los datos', { errors });
    }
    const verdict = await this.verifySecondFactor(user.id, record, code);
    if (verdict === 'unavailable') {
      return fail(503, 'La verificación con la aplicación de autenticación no está disponible ahora mismo. '
        + 'Usa un código de recuperación o inténtalo más tarde.', { code: 'two_factor_unavailable' });
    }
    if (verdict !== 'ok') {
      await this.recordEvent('two-factor-fail', user.id, ip);
      return fail(400, 'Revisa los datos', { errors: { code: 'El código de verificación no es correcto' } });
    }
    return ok({ ok: true as const });
  }
}
