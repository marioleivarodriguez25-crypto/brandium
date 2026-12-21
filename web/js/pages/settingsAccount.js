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


  // ───── Verificación en dos pasos (2FA TOTP) ─────
  // El secreto y los códigos de recuperación se muestran una sola vez y no se
  // guardan en el navegador: viven en el DOM hasta confirmar o cancelar.
  const twoFactorBox = h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Cargando verificación en dos pasos…'));
  const codeInput = () => textInput('', { autocomplete: 'one-time-code', maxlength: '32' });
  const showRecoveryCodes = (codes, doneLabel) => {
    const done = h('button', { class: 'btn btn-primary', type: 'button' }, doneLabel);
    done.addEventListener('click', loadTwoFactor);
    twoFactorBox.replaceChildren(
      h('div', { class: 'notice warn' },
        h('strong', null, 'Guarda estos códigos de recuperación ahora.'),
        ' Se muestran una sola vez. Cada uno vale para entrar una vez si pierdes tu aplicación de autenticación. '
        + 'Guárdalos en un sitio seguro, fuera de Brandium.'),
      h('div', { class: 'notice', style: 'font-family:monospace; font-size:15px; line-height:1.9' },
        ...codes.map((c) => h('div', null, c))),
      h('div', null, done));
  };
  async function loadTwoFactor() {
    let st;
    try {
      st = await api.twoFactorStatus();
    } catch {
      twoFactorBox.replaceChildren(h('p', { class: 'muted' }, 'No se pudo cargar el estado de la verificación en dos pasos.'));
      return;
    }
    if (!st.configured && !st.enabled) {
      twoFactorBox.replaceChildren(h('p', { class: 'muted' },
        'La verificación en dos pasos no está configurada en este servidor todavía. '
        + 'Quien lo administra debe definir la clave de cifrado (BRANDIUM_2FA_ENCRYPTION_KEY) para poder activarla.'));
      return;
    }
    if (!st.enabled) {
      const f2 = { currentPassword: field({ label: 'Contraseña actual', control: pw('current-password') }) };
      const btn2 = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Activar verificación en dos pasos');
      const form2 = h('form', { novalidate: true, class: 'stack', style: 'max-width:460px' },
        h('p', { class: 'muted' },
          'Además de tu contraseña, al entrar se pedirá un código de tu aplicación de autenticación '
          + '(Google Authenticator, 1Password, etc.). Es voluntario y solo afecta a tu cuenta.'),
        st.pending ? h('div', { class: 'notice warn' },
          'Tienes una activación empezada sin confirmar. Al empezar de nuevo, la clave anterior dejará de valer.') : null,
        f2.currentPassword.el, h('div', null, btn2));
      form2.addEventListener('submit', async (e) => {
        e.preventDefault();
        btn2.disabled = true;
        try {
          const setup = await api.twoFactorSetup({ currentPassword: f2.currentPassword.control.value });
          showTwoFactorConfirm(setup);
        } catch (err) {
          if (!(err instanceof ApiError)) throw err;
          if (!applyErrors(f2, err.fields)) toast(err.message, 'error');
          btn2.disabled = false;
        }
      });
      twoFactorBox.replaceChildren(form2);
      return;
    }
    // Activado: estado, regenerar códigos y desactivar (contraseña + código).
    const regenF = {
      currentPassword: field({ label: 'Contraseña actual', control: pw('current-password') }),
      code: field({ label: 'Código de verificación o de recuperación', control: codeInput() }),
    };
    const regenBtn = h('button', { class: 'btn', type: 'submit' }, 'Generar códigos de recuperación nuevos');
    const regenForm = h('form', { novalidate: true, class: 'stack', style: 'max-width:460px' },
      h('p', { class: 'muted' },
        `Verificación en dos pasos activada${st.confirmedAt ? ` desde el ${fmtDate(st.confirmedAt)}` : ''}. `
        + `Te quedan ${st.recoveryCodesRemaining} código${st.recoveryCodesRemaining === 1 ? '' : 's'} de recuperación sin usar. `
        + 'Generar unos nuevos invalida todos los anteriores.'),
      regenF.currentPassword.el, regenF.code.el, h('div', null, regenBtn));
    regenForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      regenBtn.disabled = true;
      try {
        const res = await api.twoFactorRecoveryCodes({
          currentPassword: regenF.currentPassword.control.value, code: regenF.code.control.value.trim(),
        });
        showRecoveryCodes(res.recoveryCodes, 'He guardado los códigos');
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (!applyErrors(regenF, err.fields)) toast(err.message, 'error');
        regenBtn.disabled = false;
      }
    });
    const disableF = {
      currentPassword: field({ label: 'Contraseña actual', control: pw('current-password') }),
      code: field({ label: 'Código de verificación o de recuperación', control: codeInput() }),
    };
    const disableBtn = h('button', { class: 'btn btn-danger', type: 'submit' }, 'Desactivar verificación en dos pasos');
    const disableForm = h('form', { novalidate: true, class: 'stack', style: 'max-width:460px' },
      disableF.currentPassword.el, disableF.code.el, h('div', null, disableBtn));
    disableForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!(await confirmDialog({
        title: 'Desactivar verificación en dos pasos',
        message: 'Tu cuenta quedará protegida solo con la contraseña y los códigos de recuperación dejarán de valer. '
          + 'Se cerrarán tus sesiones en otros dispositivos.',
        confirmLabel: 'Sí, desactivar',
        danger: true,
      }))) return;
      disableBtn.disabled = true;
      try {
        await api.twoFactorDisable({
          currentPassword: disableF.currentPassword.control.value, code: disableF.code.control.value.trim(),
        });
        toast('Verificación en dos pasos desactivada');
        loadSessions();
        loadTwoFactor();
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (!applyErrors(disableF, err.fields)) toast(err.message, 'error');
        disableBtn.disabled = false;
      }
    });
    twoFactorBox.replaceChildren(regenForm, disableForm);
  }
  function showTwoFactorConfirm(setup) {
    const f3 = {
      code: field({
        label: 'Código de 6 dígitos de tu aplicación',
        hint: 'Para confirmar que la aplicación quedó bien configurada. Este código no valdrá para entrar: espera al siguiente.',
        control: codeInput(),
      }),
    };
    const btn3 = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Confirmar y activar');
    const cancel = h('button', { class: 'btn btn-ghost', type: 'button' }, 'Cancelar');
    cancel.addEventListener('click', loadTwoFactor);
    const form3 = h('form', { novalidate: true, class: 'stack', style: 'max-width:560px' },
      h('div', { class: 'notice warn' },
        h('strong', null, 'Esta clave se muestra una sola vez.'),
        ' Añádela ahora a tu aplicación de autenticación. Si cierras esta pantalla sin confirmar, '
        + 'tendrás que empezar de nuevo y esta clave dejará de valer.'),
      h('p', { class: 'muted' },
        'En el móvil, abre este enlace con tu aplicación de autenticación: ',
        h('a', { href: setup.otpauthUri }, 'Añadir Brandium a mi aplicación')),
      h('p', { class: 'muted' }, 'O escribe esta clave a mano en la aplicación (cuenta: tu correo, emisor: Brandium):'),
      h('div', { class: 'notice', style: 'font-family:monospace; font-size:16px; letter-spacing:1px' }, setup.manualKey),
      f3.code.el,
      h('div', { style: 'display:flex; gap:8px' }, btn3, cancel));
    form3.addEventListener('submit', async (e) => {
      e.preventDefault();
      btn3.disabled = true;
      try {
        const res = await api.twoFactorConfirm({ code: f3.code.control.value.trim() });
        toast('Verificación en dos pasos activada. Se han cerrado tus sesiones en otros dispositivos.');
        loadSessions();
        showRecoveryCodes(res.recoveryCodes, 'He guardado los códigos');
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (!applyErrors(f3, err.fields)) toast(err.message, 'error');
        btn3.disabled = false;
      }
    });
    twoFactorBox.replaceChildren(form3);
    f3.code.control.focus();
  }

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
    h('h2', { class: 'section-title' }, 'Verificación en dos pasos (2FA)'),
    twoFactorBox,
    h('h2', { class: 'section-title' }, 'Seguridad'),
    sessionsBox,
    h('div', null, logoutAllBtn),
    closeCompanyPanel()));
  loadSessions();
  loadBilling();
  loadTwoFactor();
}
