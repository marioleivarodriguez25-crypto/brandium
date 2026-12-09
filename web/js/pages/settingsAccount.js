// Mi cuenta: datos propios y cambio de contraseña.
import { api, ApiError } from '../api.js';
import { h } from '../dom.js';
import { applyErrors, field } from '../forms.js';
import { ROLE_LABELS, session } from '../session.js';
import { toast } from '../ui.js';

const pw = (autocomplete) => h('input', { class: 'input', type: 'password', autocomplete, maxlength: '200' });

export function mount(container) {
  const u = session.user;
  const f = {
    currentPassword: field({ label: 'Contraseña actual', control: pw('current-password') }),
    newPassword: field({ label: 'Contraseña nueva', hint: 'Mínimo 10 caracteres. Al cambiarla se cierran tus sesiones en otros dispositivos.', control: pw('new-password') }),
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
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      if (!applyErrors(f, err.fields)) toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
  container.append(h('div', { class: 'stack' },
    u ? h('div', { class: 'notice' }, h('strong', null, u.name), ` · ${u.email} · ${ROLE_LABELS[u.role]}`) : h('div', { class: 'notice' }, 'Este servidor no tiene cuentas activadas.'),
    u ? form : null));
}
