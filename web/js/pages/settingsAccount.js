// Mi cuenta: datos propios, cambio de contraseña y seguridad (S3: estado de
// verificación del correo, sesiones abiertas y cierre de todas las sesiones).
import { api, ApiError } from '../api.js';
import { h } from '../dom.js';
import { applyErrors, field } from '../forms.js';
import { ROLE_LABELS, session } from '../session.js';
import { confirmDialog, toast } from '../ui.js';

const pw = (autocomplete) => h('input', { class: 'input', type: 'password', autocomplete, maxlength: '200' });
const fmtDate = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('es-ES', { dateStyle: 'medium', timeStyle: 'short' });
};

export function mount(container) {
  const u = session.user;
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

  // ───── Seguridad ─────
  const sessionsBox = h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Cargando sesiones…'));
  async function loadSessions() {
    if (!u) return;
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

  const verified = u?.emailVerified
    ? `Correo verificado${u.emailVerifiedAt ? ` el ${fmtDate(u.emailVerifiedAt)}` : ''}.`
    : 'Correo sin verificar.';

  container.append(h('div', { class: 'stack' },
    u ? h('div', { class: 'notice' }, h('strong', null, u.name), ` · ${u.email} · ${ROLE_LABELS[u.role]} · ${verified}`) : h('div', { class: 'notice' }, 'Este servidor no tiene cuentas activadas.'),
    u ? h('h2', { class: 'section-title' }, 'Contraseña') : null,
    u ? form : null,
    u ? h('h2', { class: 'section-title' }, 'Seguridad') : null,
    u ? sessionsBox : null,
    u ? h('div', null, logoutAllBtn) : null));
  loadSessions();
}
