// Mi cuenta (S5): centro de cuenta — perfil, empresa activa y rol, enlaces a
// empresa/facturación/seguridad, resumen de suscripción, sesiones y, solo
// para el propietario, cierre de la empresa con confirmación por nombre.
import { SUBSCRIPTION_STATUS_LABELS } from '/shared/billing.js';
import { api, ApiError } from '../api.js';
import { h, dateShort, icon } from '../dom.js';
import { applyErrors, field, textInput } from '../forms.js';
import { ROLE_LABELS, TENANT_ROLE_LABELS, session } from '../session.js';
import { confirmDialog, toast } from '../ui.js';

const pw = (autocomplete) => h('input', { class: 'input', type: 'password', autocomplete, maxlength: '200' });
const fmtDate = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('es-ES', { dateStyle: 'medium', timeStyle: 'short' });
};

export function mount(container) {
  const u = session.user;
  if (!u) {
    container.append(h('div', { class: 'notice' }, 'Este servidor no tiene cuentas activadas.'));
    return;
  }
  const tenantName = session.tenant?.name ?? session.settings.businessName ?? '';
  const tenantRole = TENANT_ROLE_LABELS[session.tenantRole] ?? ROLE_LABELS[u.role] ?? u.role;
  const verified = u.emailVerified
    ? `Correo verificado${u.emailVerifiedAt ? ` el ${fmtDate(u.emailVerifiedAt)}` : ''}.`
    : 'Correo sin verificar.';

  // ───── Perfil ─────
  const nameField = field({ label: 'Tu nombre', hint: 'Así te verán tus compañeros en actividad e invitaciones.', control: textInput(u.name, { maxlength: '120', autocomplete: 'name' }) });
  const nameBtn = h('button', { class: 'btn btn-primary', type: 'submit', 'data-ro': '1' }, 'Guardar nombre');
  const profileForm = h('form', { novalidate: true, class: 'stack', style: 'max-width:460px' }, nameField.el, h('div', null, nameBtn));
  profileForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = nameField.control.value.trim();
    nameBtn.disabled = true;
    try {
      const res = await api.updateProfile(name);
      session.user.name = res?.name ?? name;
      nameField.setError(null);
      toast('Nombre actualizado');
    } catch (err) {
      if (err instanceof ApiError && err.fields.name) nameField.setError(err.fields.name);
      else toast(err instanceof ApiError ? err.message : 'No se pudo guardar el nombre', 'error');
    } finally {
      nameBtn.disabled = false;
    }
  });

  // ───── Suscripción (resumen, fail-open; el detalle vive en Facturación) ─────
  const billingBox = h('p', { class: 'muted' }, 'Cargando resumen de suscripción…');
  async function loadBilling() {
    try {
      const ov = await api.billing();
      const sub = ov.subscription;
      const planName = sub?.planId
        ? ov.plans?.find((p) => p.id === sub.planId)?.name ?? sub.planId
        : ov.trial ? `${ov.plans?.find((p) => p.id === ov.trial.planId)?.name ?? 'Plan'} (prueba)` : 'Sin plan';
      const status = sub?.status ?? (ov.trial && ov.entitlement?.inTrial ? 'trialing' : 'none');
      const bits = [`Plan ${planName}`, SUBSCRIPTION_STATUS_LABELS[status] ?? status];
      if (ov.trial && !ov.trial.converted && ov.entitlement?.inTrial) bits.push(`quedan ${ov.trial.daysLeft} día${ov.trial.daysLeft === 1 ? '' : 's'} de prueba`);
      if (sub?.cancelAtPeriodEnd && sub.currentPeriodEnd) bits.push(`cancelación programada para el ${dateShort(sub.currentPeriodEnd)}`);
      else if (sub?.currentPeriodEnd && status === 'active') bits.push(`renueva el ${dateShort(sub.currentPeriodEnd)}`);
      billingBox.replaceChildren(
        h('span', null, bits.join(' · ') + '. '),
        h('a', { href: '#/settings/billing' }, 'Gestionar facturación'));
    } catch {
      billingBox.replaceChildren(
        h('span', null, 'No se pudo cargar el resumen de suscripción. '),
        h('a', { href: '#/settings/billing' }, 'Ir a Facturación'));
    }
  }

  // ───── Contraseña ─────
  const f = {
    currentPassword: field({ label: 'Contraseña actual', control: pw('current-password') }),
    newPassword: field({ label: 'Contraseña nueva', hint: 'Mínimo 10 caracteres. Al cambiarla, esta sesión se renueva y se cierran las de otros dispositivos.', control: pw('new-password') }),
  };
  const btn = h('button', { class: 'btn btn-primary', type: 'submit', 'data-ro': '1' }, 'Cambiar contraseña');
  const form = h('form', { novalidate: true, class: 'stack', style: 'max-width:460px' }, ...Object.values(f).map((x) => x.el), h('div', null, btn));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    btn.disabled = true;
    try {
      await api.changePassword({ currentPassword: f.currentPassword.control.value, newPassword: f.newPassword.control.value });
      applyErrors(f, {});
      form.reset();
      toast('Contraseña cambiada');
      loadSessions();
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      if (!applyErrors(f, err.fields)) toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // ───── Sesiones ─────
  const sessionsBox = h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Cargando sesiones…'));
  async function loadSessions() {
    try {
      const sessions = await api.sessions();
      sessionsBox.replaceChildren(
        h('p', { class: 'muted' }, sessions.length === 1
          ? 'Tienes 1 sesión abierta.'
          : `Tienes ${sessions.length} sesiones abiertas.`),
        ...sessions.map((s) => h('div', { class: 'notice session-row' },
          h('span', null,
            h('strong', null, s.current ? 'Esta sesión' : 'Sesión'),
            ` · desde el ${fmtDate(s.createdAt)} · última actividad ${fmtDate(s.lastSeenAt)}`),
          h('button', {
            class: 'btn btn-sm btn-danger', type: 'button',
            onClick: async () => {
              const label = s.current ? 'Cerrar esta sesión' : 'Cerrar esa sesión';
              if (!(await confirmDialog({ title: label, message: 'Esa sesión dejará de tener acceso de inmediato.', confirmLabel: label, danger: true }))) return;
              try {
                const res = await api.revokeSession(s.id);
                if (res.revokedCurrent) { location.hash = '#/'; location.reload(); return; }
                toast('Sesión cerrada');
                loadSessions();
              } catch (err) {
                toast(err instanceof ApiError ? err.message : 'No se pudo cerrar la sesión', 'error');
              }
            },
          }, 'Cerrar'))),
      );
    } catch {
      sessionsBox.replaceChildren(h('p', { class: 'muted' }, 'No se pudieron cargar las sesiones.'));
    }
  }

  const logoutAllBtn = h('button', { class: 'btn btn-danger', type: 'button' }, 'Cerrar todas las sesiones');
  logoutAllBtn.addEventListener('click', async () => {
    if (!(await confirmDialog({
      title: 'Cerrar todas las sesiones',
      message: 'Se cerrará tu sesión aquí y en todos los dispositivos. Tendrás que iniciar sesión de nuevo.',
      confirmLabel: 'Cerrar todas',
      danger: true,
    }))) return;
    try {
      await api.logoutAll();
    } catch { /* si falla, igualmente se recarga */ }
    location.hash = '#/';
    location.reload();
  });

  // ───── Cierre de empresa (solo propietario) ─────
  function closeCompanyPanel() {
    if (session.tenantRole !== 'owner' || !tenantName) return null;
    const accepted = [tenantName, session.settings.businessName].filter(Boolean);
    const confirmField = field({
      label: `Escribe el nombre exacto de la empresa para confirmar: ${tenantName}`,
      control: textInput('', { maxlength: '160', autocomplete: 'off', placeholder: tenantName }),
    });
    const closeBtn = h('button', { class: 'btn btn-danger', type: 'button', disabled: true }, 'Cerrar la empresa');
    confirmField.control.addEventListener('input', () => {
      closeBtn.disabled = !accepted.includes(confirmField.control.value.trim());
      confirmField.setError(null);
    });
    closeBtn.addEventListener('click', async () => {
      const confirmName = confirmField.control.value.trim();
      const ok = await confirmDialog({
        title: 'Cerrar la empresa',
        message: [
          `La empresa «${tenantName}» quedará suspendida y se cerrarán todas las sesiones, incluida la tuya.`,
          'El equipo perderá el acceso. Si solo quieres salir de tu cuenta, cancela y usa «Cerrar sesión».',
        ],
        confirmLabel: 'Sí, cerrar la empresa',
        danger: true,
      });
      if (!ok) return;
      closeBtn.disabled = true;
      try {
        await api.closeAccount(confirmName);
        toast('Empresa cerrada. Se han cerrado todas las sesiones.');
        location.hash = '#/';
        location.reload();
      } catch (err) {
        closeBtn.disabled = false;
        if (err instanceof ApiError && err.status === 400) confirmField.setError(err.message);
        else toast(err instanceof ApiError ? err.message : 'No se pudo cerrar la empresa', 'error');
      }
    });
    return h('section', { class: 'panel danger-zone stack' },
      h('h2', { class: 'section-title' }, 'Zona peligrosa'),
      h('p', { class: 'muted' }, 'Cerrar la empresa la suspende y cierra todas las sesiones del equipo. Solo puede hacerlo el propietario.'),
      h('div', { style: 'max-width:460px' }, confirmField.el),
      h('div', null, closeBtn));
  }

  const linkCard = (href, title, text) =>
    h('a', { class: 'account-link', href },
      h('span', null, h('strong', null, title), h('span', { class: 'account-link-text' }, text)),
      icon('arrow', { size: 16, cls: '' }));

  container.append(h('div', { class: 'stack' },
    h('div', { class: 'notice' },
      h('strong', null, u.name), ` · ${u.email} · ${verified}`,
      tenantName ? h('span', null, h('br'), 'Empresa activa: ', h('strong', null, tenantName), ` · Tu rol: ${tenantRole}`) : null),
    h('h2', { class: 'section-title' }, 'Perfil'),
    profileForm,
    h('h2', { class: 'section-title' }, 'Empresa y suscripción'),
    billingBox,
    h('div', { class: 'account-links no-print' },
      linkCard('#/settings/companies', 'Empresa y miembros', 'Invitaciones, roles y empresas a las que perteneces.'),
      linkCard('#/settings/billing', 'Facturación', 'Plan, método de pago, facturas y cancelación.'),
      linkCard('#/settings/business', 'Negocio y objetivos', 'Datos del establecimiento, IVA y Food Cost objetivo.'),
      linkCard('#/onboarding', 'Configuración inicial', 'Repasar o completar la guía de primeros pasos.'),
      linkCard('#/notifications', 'Notificaciones', 'Avisos de stock, Food Cost, precios y suscripción.'),
      linkCard('#/help', 'Ayuda', 'Guías por módulo e indicadores explicados.')),
    h('h2', { class: 'section-title' }, 'Contraseña'),
    form,
    h('h2', { class: 'section-title' }, 'Seguridad'),
    sessionsBox,
    h('div', null, logoutAllBtn),
    closeCompanyPanel()));
  loadSessions();
  loadBilling();
}
