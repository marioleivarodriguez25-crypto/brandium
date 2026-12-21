import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AccountsStore } from '../data/accountsStore.ts';
import type { PublicUser } from '../shared/accounts.ts';
import {
  TENANT_ROLES, hasPermission, type Invitation, type MembershipView, type Tenant, type TenantContext, type TenantRole,
} from '../shared/tenancy.ts';
import type { FieldErrors } from '../shared/types.ts';
import { runWithTenant } from '../tenancy/context.ts';
import { fail, ok, type ServiceResult } from './result.ts';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const sha = (token: string): string => createHash('sha256').update(token).digest('hex');

export interface TenantServiceDeps {
  store: AccountsStore;
  now?: () => Date;
  /** Límite de usuarios del plan (S4); sin él o con BILLING_ENFORCE apagado, siempre permite. */
  assertCanAddMember?: (
    tenantId: string,
    opts?: { countPendingInvitations?: boolean },
  ) => Promise<ServiceResult<{ ok: true }>>;
  /** Límite de locales del plan (S4) al crear otra empresa. */
  assertCanCreateLocation?: (userId: string) => Promise<ServiceResult<{ ok: true }>>;
}

/**
 * Empresas, membresías e invitaciones (S2).
 * Toda operación valida en el servidor la membresía y el rol del actor en ESA empresa:
 * el tenant_id que venga del cliente nunca se acepta sin comprobar.
 */
export class TenantService {
  private readonly store: AccountsStore;
  private readonly now: () => Date;
  private readonly assertCanAddMember: TenantServiceDeps['assertCanAddMember'];
  private readonly assertCanCreateLocation: TenantServiceDeps['assertCanCreateLocation'];

  constructor(deps: TenantServiceDeps) {
    this.store = deps.store;
    this.now = deps.now ?? (() => new Date());
    this.assertCanAddMember = deps.assertCanAddMember;
    this.assertCanCreateLocation = deps.assertCanCreateLocation;
  }

  /** Empresas del usuario con su rol en cada una. */
  async listMine(userId: string): Promise<MembershipView[]> {
    return this.store.listMembershipsForUser(userId);
  }

  /**
   * Resuelve la empresa activa de una sesión: la guardada si sigue siendo válida
   * (membresía vigente y empresa activa), si no la primera empresa activa del usuario.
   */
  async resolveActive(userId: string, preferredTenantId: string | null | undefined): Promise<MembershipView | null> {
    const mine = await this.listMine(userId);
    const usable = mine.filter((m) => m.active);
    return usable.find((m) => m.tenant.id === preferredTenantId && m.tenant.status === 'active')
      ?? usable.find((m) => m.tenant.status === 'active')
      ?? usable[0]
      ?? null;
  }

  /** Crea una empresa nueva y deja al creador como propietario. */
  async create(user: PublicUser, input: unknown): Promise<ServiceResult<{ tenant: Tenant; role: TenantRole }>> {
    const raw = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
    if (!raw) return fail(400, 'Datos no válidos');
    const errors: FieldErrors = {};
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) errors.name = 'El nombre de la empresa es obligatorio';
    else if (name.length > 120) errors.name = 'El nombre no puede superar 120 caracteres';
    const legalName = typeof raw.legalName === 'string' && raw.legalName.trim() ? raw.legalName.trim() : null;
    if (legalName && legalName.length > 160) errors.legalName = 'La razón social no puede superar 160 caracteres';
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });
    if (this.assertCanCreateLocation) {
      const limit = await this.assertCanCreateLocation(user.id);
      if (!limit.ok) return limit;
    }

    const now = this.now().toISOString();
    const tenant: Tenant = {
      id: randomUUID(), name, legalName, status: 'active', config: {}, createdAt: now, updatedAt: now,
    };
    await runWithTenant({ tenantId: tenant.id, userId: user.id, role: 'owner' }, async () => {
      await this.store.createTenant(tenant);
      await this.store.upsertMembership({ tenantId: tenant.id, userId: user.id, role: 'owner', createdAt: now, updatedAt: now });
      // Ajustes iniciales de la empresa: solo el nombre que el propio usuario acaba de escribir.
      await this.store.setSettings({ businessName: name, ...(legalName ? { legalName } : {}) }, now);
    });
    return ok({ tenant, role: 'owner' as TenantRole });
  }

  /** Cambia la empresa activa de la sesión, solo si el usuario es miembro de ella. */
  async switchTenant(sessionId: string, userId: string, tenantId: unknown): Promise<ServiceResult<MembershipView>> {
    if (typeof tenantId !== 'string' || !tenantId) return fail(400, 'Falta la empresa');
    const mine = await this.listMine(userId);
    const target = mine.find((m) => m.tenant.id === tenantId);
    if (!target) return fail(403, 'No perteneces a esa empresa', { code: 'not_a_member' });
    if (target.tenant.status !== 'active') return fail(403, 'Esa empresa está suspendida', { code: 'tenant_suspended' });
    await this.store.setSessionTenant(sessionId, tenantId);
    return ok(target);
  }

  /** Renombra o suspende/reactiva la empresa activa (solo propietario). */
  async updateActive(ctx: TenantContext, input: unknown): Promise<ServiceResult<Tenant>> {
    if (!hasPermission(ctx.role, 'tenant:admin')) return fail(403, 'Solo el propietario puede cambiar la empresa');
    const tenant = await this.store.getTenant(ctx.tenantId);
    if (!tenant) return fail(404, 'Empresa no encontrada');
    const raw = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
    if (!raw) return fail(400, 'Datos no válidos');
    const errors: FieldErrors = {};
    const next = { ...tenant };
    if (raw.name !== undefined) {
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      if (!name || name.length > 120) errors.name = 'El nombre es obligatorio (máximo 120 caracteres)';
      else next.name = name;
    }
    if (raw.legalName !== undefined) {
      const legalName = typeof raw.legalName === 'string' && raw.legalName.trim() ? raw.legalName.trim() : null;
      if (legalName && legalName.length > 160) errors.legalName = 'La razón social no puede superar 160 caracteres';
      else next.legalName = legalName;
    }
    if (raw.status !== undefined) {
      if (raw.status !== 'active' && raw.status !== 'suspended') errors.status = 'El estado no es válido';
      else next.status = raw.status;
    }
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });
    next.updatedAt = this.now().toISOString();
    await this.store.updateTenant(next);
    return ok(next);
  }

  async members(ctx: TenantContext): Promise<ServiceResult<MembershipView[]>> {
    if (!hasPermission(ctx.role, 'members:read')) return fail(403, 'Tu rol no permite ver los miembros');
    return ok(await this.store.listMembers(ctx.tenantId));
  }

  private canManage(actor: TenantRole, targetRole: TenantRole, newRole?: TenantRole): boolean {
    if (actor === 'owner') return true;
    if (actor !== 'admin') return false;
    // Un administrador gestiona gestores y empleados; nunca propietarios ni otros administradores,
    // y no puede conceder roles de administrador o propietario.
    if (targetRole === 'owner' || targetRole === 'admin') return false;
    if (newRole === 'owner' || newRole === 'admin') return false;
    return true;
  }

  async changeMemberRole(ctx: TenantContext, userId: string, input: unknown): Promise<ServiceResult<MembershipView[]>> {
    if (!hasPermission(ctx.role, 'members:write')) return fail(403, 'Tu rol no permite gestionar miembros');
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const role = raw.role;
    if (typeof role !== 'string' || !(TENANT_ROLES as readonly string[]).includes(role)) {
      return fail(400, 'Revisa los datos', { errors: { role: 'El rol no es válido' } });
    }
    const target = await this.store.getMembership(ctx.tenantId, userId);
    if (!target) return fail(404, 'Esa persona no es miembro de esta empresa');
    if (!this.canManage(ctx.role, target.role, role as TenantRole)) {
      return fail(403, 'No puedes cambiar el rol de esa persona');
    }
    if (target.role === 'owner' && role !== 'owner' && (await this.store.countTenantOwners(ctx.tenantId)) <= 1) {
      return fail(409, 'Debe quedar al menos un propietario activo. Nombra antes a otro propietario.');
    }
    await this.store.upsertMembership({ ...target, role: role as TenantRole, updatedAt: this.now().toISOString() });
    return ok(await this.store.listMembers(ctx.tenantId));
  }

  async removeMember(ctx: TenantContext, userId: string): Promise<ServiceResult<MembershipView[]>> {
    if (!hasPermission(ctx.role, 'members:write')) return fail(403, 'Tu rol no permite gestionar miembros');
    const target = await this.store.getMembership(ctx.tenantId, userId);
    if (!target) return fail(404, 'Esa persona no es miembro de esta empresa');
    if (!this.canManage(ctx.role, target.role)) return fail(403, 'No puedes retirar a esa persona');
    if (target.role === 'owner' && (await this.store.countTenantOwners(ctx.tenantId)) <= 1) {
      return fail(409, 'Debe quedar al menos un propietario activo. Nombra antes a otro propietario.');
    }
    await this.store.deleteMembership(ctx.tenantId, userId);
    return ok(await this.store.listMembers(ctx.tenantId));
  }

  /** Invita por correo. El token en claro se devuelve una sola vez; en la base solo vive su hash. */
  async invite(ctx: TenantContext, input: unknown): Promise<ServiceResult<{ invitation: Omit<Invitation, 'tokenHash'>; token: string }>> {
    if (!hasPermission(ctx.role, 'members:write')) return fail(403, 'Tu rol no permite invitar');
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const errors: FieldErrors = {};
    const email = typeof raw.email === 'string' ? raw.email.trim() : '';
    if (!email || email.length > 160 || !EMAIL_PATTERN.test(email)) errors.email = 'El correo no es válido';
    const role = raw.role;
    if (typeof role !== 'string' || !(TENANT_ROLES as readonly string[]).includes(role)) errors.role = 'El rol no es válido';
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });
    if (!this.canManage(ctx.role, 'employee', role as TenantRole)) {
      return fail(403, 'No puedes invitar con ese rol');
    }
    const existing = (await this.store.listMembers(ctx.tenantId)).find((m) => m.email.toLowerCase() === email.toLowerCase());
    if (existing) return fail(409, 'Esa persona ya es miembro de esta empresa', { errors: { email: 'Ya es miembro de esta empresa' } });
    const pending = (await this.store.listInvitations(ctx.tenantId))
      .some((i) => i.status === 'pending' && i.email.toLowerCase() === email.toLowerCase());
    if (pending) return fail(409, 'Ya hay una invitación pendiente para ese correo', { errors: { email: 'Ya hay una invitación pendiente' } });

    if (this.assertCanAddMember) {
      const limit = await this.assertCanAddMember(ctx.tenantId);
      if (!limit.ok) return limit;
    }
    const now = this.now();
    const token = randomBytes(32).toString('base64url');
    const invitation: Invitation = {
      id: randomUUID(), tenantId: ctx.tenantId, email, role: role as TenantRole, tokenHash: sha(token),
      status: 'pending', invitedBy: ctx.userId, expiresAt: new Date(now.getTime() + INVITATION_TTL_MS).toISOString(),
      acceptedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
    };
    try {
      await this.store.createInvitation(invitation);
    } catch (err) {
      if (err instanceof Error && /UNIQUE/i.test(err.message)) {
        return fail(409, 'Ya hay una invitación pendiente para ese correo', { errors: { email: 'Ya hay una invitación pendiente' } });
      }
      throw err;
    }
    const { tokenHash: _omit, ...pub } = invitation;
    return ok({ invitation: pub, token });
  }

  async invitations(ctx: TenantContext): Promise<ServiceResult<Array<Omit<Invitation, 'tokenHash'>>>> {
    if (!hasPermission(ctx.role, 'members:read')) return fail(403, 'Tu rol no permite ver las invitaciones');
    const list = await this.store.listInvitations(ctx.tenantId);
    return ok(list.map(({ tokenHash: _omit, ...rest }) => rest));
  }

  async revokeInvitation(ctx: TenantContext, invitationId: string): Promise<ServiceResult<{ ok: true }>> {
    if (!hasPermission(ctx.role, 'members:write')) return fail(403, 'Tu rol no permite gestionar invitaciones');
    const list = await this.store.listInvitations(ctx.tenantId);
    const inv = list.find((i) => i.id === invitationId);
    if (!inv) return fail(404, 'Invitación no encontrada');
    if (inv.status === 'pending') {
      await this.store.updateInvitation({ ...inv, status: 'revoked', updatedAt: this.now().toISOString() });
    }
    return ok({ ok: true as const });
  }

  /**
   * Acepta una invitación con la cuenta ya iniciada: el correo de la invitación debe ser
   * el de la cuenta. No crea cuentas nuevas (la autenticación completa llega en otra fase).
   */
  async acceptInvitation(user: PublicUser, input: unknown): Promise<ServiceResult<MembershipView>> {
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const token = typeof raw.token === 'string' ? raw.token.trim() : '';
    if (!token || token.length > 200) return fail(400, 'Falta el código de invitación');
    const inv = await this.store.getInvitationByTokenHash(sha(token));
    if (!inv || inv.status !== 'pending') return fail(404, 'La invitación no existe o ya no es válida');
    if (new Date(inv.expiresAt) <= this.now()) {
      await this.store.updateInvitation({ ...inv, status: 'expired', updatedAt: this.now().toISOString() });
      return fail(410, 'La invitación ha caducado. Pide una nueva.');
    }
    if (inv.email.toLowerCase() !== user.email.toLowerCase()) {
      return fail(403, 'La invitación es para otro correo');
    }
    const now = this.now().toISOString();
    const existing = await this.store.getMembership(inv.tenantId, user.id);
    if (!existing && this.assertCanAddMember) {
      // Esta invitación ya reservó su plaza al crearse: no se cuentan las
      // pendientes o la propia aceptación se bloquearía a sí misma.
      const limit = await this.assertCanAddMember(inv.tenantId, { countPendingInvitations: false });
      if (!limit.ok) return limit;
    }
    if (!existing) {
      await this.store.upsertMembership({
        tenantId: inv.tenantId, userId: user.id, role: inv.role, createdAt: now, updatedAt: now,
      });
    }
    await this.store.updateInvitation({ ...inv, status: 'accepted', acceptedAt: now, updatedAt: now });
    const mine = await this.listMine(user.id);
    const view = mine.find((m) => m.tenant.id === inv.tenantId);
    if (!view) return fail(409, 'No se pudo completar la invitación');
    return ok(view);
  }
}
