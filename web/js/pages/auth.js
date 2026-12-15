// Pantallas de acceso: primer arranque (crear propietario) e inicio de sesión.
import { api, ApiError } from '../api.js';
import { h, brandMark } from '../dom.js';
import { field, textInput, applyErrors } from '../forms.js';

function screen(title, lead, form) {
  return h('div', { class: 'auth-screen' },
    h('div', { class: 'auth-card' },
      h('div', { class: 'auth-brand' }, brandMark(40), h('div', null, h('div', { class: 'brand-name' }, 'Brandium'), h('div', { class: 'brand-tag' }, 'Controla. Comprende. Rentabiliza.'))),
      h('h1', { class: 'auth-title' }, title),
      h('p', { class: 'muted' }, lead),
      form));
}

const password = (autocomplete) => h('input', { class: 'input', type: 'password', autocomplete, maxlength: '200' });

/** Muestra la pantalla de acceso. `onDone({user, tenant, memberships})` se llama cuando hay sesión. */
export function showAuth(root, { setupRequired, notice }, onDone) {
  const f = setupRequired
    ? {
        name: field({ label: 'Tu nombre', control: textInput('', { autocomplete: 'name', maxlength: '80' }) }),
        email: field({ label: 'Correo electrónico', control: textInput('', { type: 'email', autocomplete: 'username', maxlength: '160' }) }),
        password: field({ label: 'Contraseña', hint: 'Mínimo 10 caracteres. No la pierdas: es la del propietario.', control: password('new-password') }),
      }
    : {
        email: field({ label: 'Correo electrónico', control: textInput('', { type: 'email', autocomplete: 'username', maxlength: '160' }) }),
        password: field({ label: 'Contraseña', control: password('current-password') }),
      };
  const msg = h('div', { class: 'notice bad', role: 'alert', hidden: true });
  const btn = h('button', { class: 'btn btn-primary', type: 'submit' }, setupRequired ? 'Crear propietario y entrar' : 'Entrar');
  const form = h('form', { class: 'stack', novalidate: true }, notice ? h('div', { class: 'notice' }, notice) : null, msg, ...Object.values(f).map((x) => x.el), btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    msg.hidden = true;
    btn.disabled = true;
    const body = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.control.value]));
    try {
      const res = setupRequired ? await api.setup(body) : await api.login(body);
      onDone(res);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      if (!applyErrors(f, err.fields)) {
        msg.textContent = err.message;
        msg.hidden = false;
      }
      btn.disabled = false;
    }
  });
  root.replaceChildren(
    screen(
      setupRequired ? 'Bienvenido a Brandium' : 'Inicia sesión',
      setupRequired ? 'Es la primera vez que se abre esta instalación. Crea la cuenta del propietario: podrá añadir después a su equipo y decidir qué puede hacer cada uno.' : 'Accede con tu cuenta para ver y gestionar los datos del negocio.',
      form,
    ),
  );
  window.__BRANDIUM_DEMO__?.decorate?.(root, onDone); // solo la demo lo define
  (setupRequired ? f.name : f.email).control.focus();
}
