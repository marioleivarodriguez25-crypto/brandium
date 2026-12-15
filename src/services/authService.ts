import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AccountsStore } from '../data/accountsStore.ts';
import { PASSWORD_MAX, PASSWORD_MIN, ROLES, type PublicUser, type Role, type UserRecord } from '../shared/accounts.ts';
import type { FieldErrors } from '../shared/types.ts';
import { dummyHash, hashPassword, verifyPassword } from './passwords.ts';
import { fail, ok, type ServiceResult } from './result.ts';
import { runWithTenant, tenantContext } from '../tenancy/context.ts';
import { DEFAULT_TENANT_ID } from '../shared/tenancy.ts';
import { TENANT_ROLES, type MembershipView, type Tenant, type TenantContext, type TenantRole } from '../shared/tenancy.ts';
import { TenantService } from './tenantService.ts';

export const toTenantRole = (role: Role): TenantRole => (role === 'owner' ? 'owner' : role === 'manager' ? 'manager' : 'employee');

export interface AuthDeps {
  store: AccountsStore;
  now?: () => Date;
  /** Para pruebas: más rápido que scrypt real. */
  hash?: (p: string) => Promise<string>;
  verify?: (p: string, h: string) => Promise<boolean>;
}

export interface AuthContext {
  user: PublicUser;
  sessionId: string;
  /** Empresa activa validada contra las membresías, y rol del usuario en ella. */
  tenant: Tenant;
  tenantRole: TenantRole;
  memberships: MembershipView[];
}

export const toLegacyRole = (role: TenantRole): Role =>
  role === 'owner' ? 'owner' : role === 'employee' ? 'viewer' : 'manager';

const SESSION_IDLE_MS = 12 * 60 * 60 * 1000; // caduca tras 12 h sin actividad
const SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000; // y como mucho a los 7 días
const TOUCH_EVERY_MS = 60 * 1000;
const MAX_FAILURES = 5;
const LOCK_WINDOW_MS = 15 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export const toPublic = (u: UserRecord): PublicUser => ({
  id: u.id, email: u.email, name: u.name, role: u.role, active: u.active, emailVerified: u.emailVerifiedAt !== null, emailVerifiedAt: u.emailVerifiedAt, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt,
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

export class AuthService {
  private readonly store: AccountsStore;
  private readonly now: () => Date;
  private readonly hash: (p: string) => Promise<string>;
  private readonly verify: (p: string, h: string) => Promise<boolean>;
  private readonly failures = new Map<string, number[]>();
  readonly tenants: TenantService;

  constructor(deps: AuthDeps) {
    this.store = deps.store;
    this.tenants = new TenantService({ store: deps.store, ...(deps.now ? { now: deps.now } : {}) });
    this.now = deps.now ?? (() => new Date());
    this.hash = deps.hash ?? hashPassword;
    this.verify = deps.verify ?? verifyPassword;
  }

  async setupRequired(): Promise<boolean> {
    return (await this.store.countUsers()) === 0;
  }

  // ───── Alta del primer propietario ─────

  async setup(input: unknown, ip = ''): Promise<ServiceResult<{ token: string; user: PublicUser; maxAgeSec: number; tenant: Tenant | null; memberships: MembershipView[] }>> {
    if (!(await this.setupRequired())) return fail(409, 'La aplicación ya está configurada. Inicia sesión.');
    const v = this.validateNewUser(input, false);
    if (!v.ok) return fail(400, 'Revisa los datos', { errors: v.errors });
    // El primer propietario nace en la empresa histórica (la única que existe en una instalación nueva).
    const user = await runWithTenant({ tenantId: DEFAULT_TENANT_ID, userId: null, role: 'owner' },
      () => this.insertUser({ ...v.value, role: 'owner' }));
    if (!user.ok) return user;
    void ip;
    const entered = { ...user.value, lastLoginAt: this.now().toISOString() };
    await this.store.updateUser(entered);
    const active = await this.tenants.resolveActive(user.value.id, null);
    const session = await this.openSession(user.value.id, active?.tenant.id ?? null);
    return ok({
      ...session,
      user: { ...toPublic(entered), ...(active ? { role: toLegacyRole(active.role), tenantRole: active.role } : {}) },
      tenant: active?.tenant ?? null,
      memberships: await this.tenants.listMine(user.value.id),
    });
  }

  // ───── Inicio y cierre de sesión ─────

  private lockKeys(email: string, ip: string): string[] {
    return [`u:${email.toLowerCase()}|${ip}`, `ip:${ip}`];
  }
  private recent(key: string): number[] {
    const cutoff = this.now().getTime() - LOCK_WINDOW_MS;
    const list = (this.failures.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  async login(input: unknown, ip = ''): Promise<ServiceResult<{ token: string; user: PublicUser; maxAgeSec: number; tenant: Tenant | null; memberships: MembershipView[] }>> {
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const email = typeof raw.email === 'string' ? raw.email.trim() : '';
    const password = typeof raw.password === 'string' ? raw.password : '';
    if (!email || !password || password.length > PASSWORD_MAX) return fail(400, 'Escribe tu correo y tu contraseña');

    const [byUser, byIp] = this.lockKeys(email, ip);
    if (this.recent(byUser!).length >= MAX_FAILURES || this.recent(byIp!).length >= MAX_FAILURES * 4) {
      return fail(429, 'Demasiados intentos fallidos. Espera unos minutos antes de volver a probar.');
    }

    const user = await this.store.findUserByEmail(email);
    const valid = user ? await this.verify(password, user.passwordHash) : (await this.verify(password, await dummyHash()), false);
    if (!user || !valid || !user.active) {
      const t = this.now().getTime();
      for (const k of this.lockKeys(email, ip)) this.failures.set(k, [...this.recent(k), t]);
      // Mismo mensaje para "no existe", "contraseña incorrecta" y "desactivado": no revela qué cuentas hay.
      return fail(401, 'Correo o contraseña incorrectos');
    }
    this.failures.delete(byUser!);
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

  async logout(token: string | null): Promise<void> {
    if (token) await this.store.deleteSession(sha(token));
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
    if (!user || !user.active) {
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

  private async insertUser(v: { name: string; email: string; password: string; role: Role }): Promise<ServiceResult<UserRecord>> {
    if (await this.store.findUserByEmail(v.email)) return fail(409, 'Ya existe un usuario con ese correo', { errors: { email: 'Ya existe un usuario con ese correo' } });
    const now = this.now().toISOString();
    const user: UserRecord = {
      id: randomUUID(), email: v.email, name: v.name, role: v.role, passwordHash: await this.hash(v.password), active: true, emailVerifiedAt: now, createdAt: now, updatedAt: now, lastLoginAt: null,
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
    const r = await this.insertUser(v.value);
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
    await this.store.updateUser({ ...user, passwordHash: await this.hash(password), updatedAt: this.now().toISOString() });
    await this.store.deleteUserSessions(id);
    return ok({ ok: true });
  }

  async changeOwnPassword(ctx: AuthContext, input: unknown): Promise<ServiceResult<{ ok: true }>> {
    const user = await this.store.getUser(ctx.user.id);
    if (!user) return fail(404, 'Usuario no encontrado');
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const errors: FieldErrors = {};
    const current = typeof raw.currentPassword === 'string' ? raw.currentPassword : '';
    if (!current || !(await this.verify(current, user.passwordHash))) errors.currentPassword = 'La contraseña actual no es correcta';
    const password = validatePassword(raw.newPassword, user.email, errors, 'newPassword');
    if (!errors.newPassword && current && password === current) errors.newPassword = 'La contraseña nueva debe ser distinta de la actual';
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });
    await this.store.updateUser({ ...user, passwordHash: await this.hash(password), updatedAt: this.now().toISOString() });
    await this.store.deleteUserSessions(user.id, ctx.sessionId); // cierra las demás sesiones
    return ok({ ok: true });
  }
}
