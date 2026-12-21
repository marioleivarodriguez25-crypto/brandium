// Pantallas de acceso (S3): primer arranque, inicio de sesión, registro con
// verificación de correo, recuperación de contraseña y verificación desde el enlace.
// Los mensajes de reenvío/recuperación son genéricos a propósito: no revelan si el
// correo está registrado. Ningún token se guarda en localStorage/sessionStorage.
import { api, ApiError } from '../api.js';
import { h, brandMark } from '../dom.js';
import { field, textInput, applyErrors } from '../forms.js';

function screen(title, lead, content) {
  return h('div', { class: 'auth-screen' },
    h('div', { class: 'auth-card' },
      h('div', { class: 'auth-brand' }, brandMark(40), h('div', null, h('div', { class: 'brand-name' }, 'Brandium'), h('div', { class: 'brand-tag' }, 'Controla. Comprende. Rentabiliza.'))),
      h('h1', { class: 'auth-title' }, title),
      lead ? h('p', { class: 'muted' }, lead) : null,
      content));
}

const passwordInput = (autocomplete) => h('input', { class: 'input', type: 'password', autocomplete, maxlength: '200' });
const emailField = (value = '') => field({
  label: 'Correo electrónico',
  control: textInput(value, { type: 'email', autocomplete: 'username', maxlength: '160' }),
});
const nameField = () => field({ label: 'Tu nombre', control: textInput('', { autocomplete: 'name', maxlength: '80' }) });

function noticeBox(kind = 'bad') {
  return h('div', { class: `notice ${kind}`, role: 'alert', hidden: true });
}
function showNotice(box, text) {
  box.textContent = text;
  box.hidden = !text;
}

/** Enlaces de navegación entre pantallas de acceso (sin recargar). */
function authLinks(links) {
  return h('div', { class: 'auth-links' },
    links.map(([label, go]) => h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: go }, label)));
}

/** Lee la vista inicial del hash: enlaces de correo (#/verify-email?token=… etc.). */
function initialView(setupRequired) {
  const raw = location.hash.replace(/^#/, '');
  const [path, query = ''] = raw.split('?');
  const token = new URLSearchParams(query).get('token') ?? '';
  if (path === '/verify-email') return { view: 'verify', token };
  if (path === '/reset-password') return { view: 'reset', token };
  if (setupRequired) return { view: 'setup' };
  if (path === '/register') return { view: 'register' };
  if (path === '/forgot-password') return { view: 'forgot' };
  return { view: 'login' };
}

/** Quita el token de la barra de direcciones tras capturarlo (no queda en el historial). */
function scrubTokenFromUrl(path) {
  try { history.replaceState(null, '', `#${path}`); } catch { /* sin historial */ }
}

/**
 * Muestra las pantallas de acceso. `onDone({user, tenant, memberships})` se llama
 * cuando hay sesión (login o alta del primer propietario).
 */
export function showAuth(root, { setupRequired, notice }, onDone) {
  const start = initialView(setupRequired);
  if (start.token) scrubTokenFromUrl(start.view === 'verify' ? '/verify-email' : '/reset-password');

  const go = (view, extra = {}) => render({ view, ...extra });

  function render(state) {
    const views = { setup, login, register, forgot, reset, verify, checkEmail };
    (views[state.view] ?? login)(state);
    window.__BRANDIUM_DEMO__?.decorate?.(root, onDone); // solo la demo lo define
  }

  function mount(title, lead, form, focusControl) {
    root.replaceChildren(screen(title, lead, form));
    focusControl?.focus();
  }

  async function submit(btn, msg, fields, action) {
    msg.hidden = true;
    btn.disabled = true;
    try {
      await action();
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      if (!fields || !applyErrors(fields, err.fields)) showNotice(msg, err.message);
      btn.disabled = false;
      return err;
    }
    return null;
  }

  // ───── Primer arranque ─────
  function setup() {
    const f = {
      name: nameField(),
      email: emailField(),
      password: field({ label: 'Contraseña', hint: 'Mínimo 10 caracteres.', control: passwordInput('new-password') }),
    };
    const msg = noticeBox();
    const btn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Crear propietario y entrar');
    const form = h('form', { class: 'stack', novalidate: true },
      notice ? h('div', { class: 'notice' }, notice) : null, msg,
      ...Object.values(f).map((x) => x.el), btn);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.control.value]));
      await submit(btn, msg, f, async () => onDone(await api.setup(body)));
    });
    mount('Bienvenido a Brandium',
      'Es la primera vez que se abre esta instalación. Crea la cuenta del propietario: podrá añadir después a su equipo y decidir qué puede hacer cada uno.',
      form, f.name.control);
  }

  // ───── Inicio de sesión ─────
  function login(state = {}) {
    const f = {
      email: emailField(state.email ?? ''),
      password: field({ label: 'Contraseña', control: passwordInput('current-password') }),
    };
    const msg = noticeBox();
    const btn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Entrar');
    const resendBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', hidden: true },
      'Reenviar el correo de verificación');
    resendBtn.addEventListener('click', async () => {
      resendBtn.disabled = true;
      try {
        const res = await api.resendVerification(f.email.control.value);
        showNotice(msg, res.message);
        msg.className = 'notice';
      } catch (err) {
        showNotice(msg, err instanceof ApiError ? err.message : 'No se pudo reenviar. Inténtalo de nuevo.');
      } finally {
        resendBtn.disabled = false;
      }
    });
    // Segundo factor: el campo aparece solo si el servidor lo pide tras la
    // contraseña correcta (403 two_factor_required). Acepta el código de 6
    // dígitos de la app de autenticación o un código de recuperación.
    const codeField = field({
      label: 'Código de verificación',
      hint: 'El código de 6 dígitos de tu aplicación de autenticación, o un código de recuperación.',
      control: textInput('', { autocomplete: 'one-time-code', maxlength: '32' }),
    });
    codeField.el.hidden = true;
    const form = h('form', { class: 'stack', novalidate: true },
      state.notice || notice ? h('div', { class: 'notice' }, state.notice ?? notice) : null, msg,
      ...Object.values(f).map((x) => x.el), codeField.el, btn, resendBtn,
      authLinks([
        ['Crear una cuenta', () => go('register')],
        ['Olvidé mi contraseña', () => go('forgot', { email: f.email.control.value })],
      ]));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = { email: f.email.control.value, password: f.password.control.value };
      if (!codeField.el.hidden && codeField.control.value.trim()) body.twoFactorCode = codeField.control.value.trim();
      const err = await submit(btn, msg, f, async () => {
        onDone(await api.login(body));
      });
      if (err?.code === 'email_unverified') resendBtn.hidden = false;
      if (err?.code === 'two_factor_required' || err?.code === 'two_factor_invalid'
        || err?.code === 'two_factor_unavailable') {
        codeField.el.hidden = false;
        if (err.code === 'two_factor_invalid') codeField.control.value = '';
        codeField.control.focus();
        btn.disabled = false;
      }
    });
    mount('Inicia sesión', 'Accede con tu cuenta para ver y gestionar los datos del negocio.', form,
      state.email ? f.password.control : f.email.control);
  }

  // ───── Registro ─────
  function register() {
    let mode = 'company'; // 'company' | 'invitation'
    const f = {
      name: nameField(),
      email: emailField(),
      password: field({ label: 'Contraseña', hint: 'Mínimo 10 caracteres.', control: passwordInput('new-password') }),
      companyName: field({ label: 'Nombre de tu empresa', control: textInput('', { autocomplete: 'organization', maxlength: '120' }) }),
      invitationToken: field({ label: 'Código de invitación', hint: 'Te lo da la persona que te invitó a su empresa.', control: textInput('', { autocomplete: 'off', maxlength: '200' }) }),
    };
    const msg = noticeBox();
    const btn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Crear cuenta');
    const modeCompany = h('button', { class: 'btn btn-sm', type: 'button', 'aria-pressed': 'true' }, 'Crear mi empresa');
    const modeInvitation = h('button', { class: 'btn btn-sm', type: 'button', 'aria-pressed': 'false' }, 'Tengo una invitación');
    const setMode = (next) => {
      mode = next;
      modeCompany.setAttribute('aria-pressed', String(mode === 'company'));
      modeInvitation.setAttribute('aria-pressed', String(mode === 'invitation'));
      modeCompany.classList.toggle('btn-primary', mode === 'company');
      modeInvitation.classList.toggle('btn-primary', mode === 'invitation');
      f.companyName.el.hidden = mode !== 'company';
      f.invitationToken.el.hidden = mode !== 'invitation';
    };
    modeCompany.addEventListener('click', () => setMode('company'));
    modeInvitation.addEventListener('click', () => setMode('invitation'));
    setMode('company');

    const form = h('form', { class: 'stack', novalidate: true }, msg,
      f.name.el, f.email.el, f.password.el,
      h('div', { class: 'auth-switch', role: 'group', 'aria-label': 'Cómo quieres entrar' }, modeCompany, modeInvitation),
      f.companyName.el, f.invitationToken.el, btn,
      authLinks([['Ya tengo una cuenta', () => go('login')]]));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = {
        name: f.name.control.value,
        email: f.email.control.value,
        password: f.password.control.value,
        ...(mode === 'company'
          ? { companyName: f.companyName.control.value }
          : { invitationToken: f.invitationToken.control.value }),
      };
      await submit(btn, msg, f, async () => {
        const res = await api.register(body);
        go('checkEmail', { email: res.email, mailSent: res.mailSent });
      });
    });
    mount('Crea tu cuenta',
      'Te enviaremos un correo para verificar tu dirección. Hasta verificarla no podrás iniciar sesión.',
      form, f.name.control);
  }

  // ───── Revisa tu correo (tras registrarse) ─────
  function checkEmail(state) {
    const msg = noticeBox('notice');
    const resend = h('button', { class: 'btn', type: 'button' }, 'Reenviar el correo de verificación');
    resend.addEventListener('click', async () => {
      resend.disabled = true;
      try {
        const res = await api.resendVerification(state.email ?? '');
        showNotice(msg, res.message);
      } catch (err) {
        showNotice(msg, err instanceof ApiError ? err.message : 'No se pudo reenviar. Inténtalo de nuevo.');
      } finally {
        resend.disabled = false;
      }
    });
    const content = h('div', { class: 'stack' },
      h('p', { class: 'muted' },
        state.mailSent === false
          ? 'Tu cuenta está creada, pero el servidor no pudo enviar el correo de verificación. Avísale a quien lo administra y pide un reenvío cuando esté resuelto.'
          : `Hemos enviado un enlace de verificación a ${state.email ?? 'tu correo'}. Ábrelo para activar tu cuenta (caduca en 24 horas).`),
      msg, resend,
      authLinks([['Ir a iniciar sesión', () => go('login', { email: state.email ?? '' })]]));
    mount('Revisa tu correo', null, content, resend);
  }

  // ───── Olvidé mi contraseña ─────
  function forgot(state = {}) {
    const f = { email: emailField(state.email ?? '') };
    const msg = noticeBox();
    const btn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Enviarme el enlace');
    const form = h('form', { class: 'stack', novalidate: true }, msg, f.email.el, btn,
      authLinks([['Volver a iniciar sesión', () => go('login')]]));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      await submit(btn, msg, f, async () => {
        const res = await api.forgotPassword(f.email.control.value);
        // Respuesta genérica: no se revela si el correo está registrado.
        msg.className = 'notice';
        showNotice(msg, res.message);
        btn.disabled = false;
      });
    });
    mount('Recupera tu contraseña',
      'Escribe tu correo y te enviaremos un enlace para elegir una contraseña nueva.',
      form, f.email.control);
  }

  // ───── Restablecer (desde el enlace del correo) ─────
  function reset(state) {
    const f = {
      newPassword: field({ label: 'Contraseña nueva', hint: 'Mínimo 10 caracteres. Al guardarla se cerrarán todas tus sesiones.', control: passwordInput('new-password') }),
    };
    const msg = noticeBox();
    const btn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Guardar contraseña nueva');
    const form = h('form', { class: 'stack', novalidate: true }, msg, f.newPassword.el, btn,
      authLinks([
        ['Pedir otro enlace', () => go('forgot')],
        ['Ir a iniciar sesión', () => go('login')],
      ]));
    if (!state.token) showNotice(msg, 'Este enlace no es válido. Pide uno nuevo desde «Olvidé mi contraseña».');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      await submit(btn, msg, f, async () => {
        await api.resetPassword(state.token, f.newPassword.control.value);
        go('login', { notice: 'Contraseña cambiada. Inicia sesión con la nueva.' });
      });
    });
    mount('Elige una contraseña nueva', null, form, f.newPassword.control);
  }

  // ───── Verificar correo (desde el enlace del correo) ─────
  function verify(state) {
    const msg = noticeBox();
    const status = h('p', { class: 'muted' }, 'Verificando tu correo…');
    const f = { email: emailField() };
    const resendBtn = h('button', { class: 'btn', type: 'submit' }, 'Reenviar el correo de verificación');
    const form = h('form', { class: 'stack', novalidate: true, hidden: true }, msg, f.email.el, resendBtn,
      authLinks([['Ir a iniciar sesión', () => go('login')]]));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      await submit(resendBtn, msg, f, async () => {
        const res = await api.resendVerification(f.email.control.value);
        msg.className = 'notice';
        showNotice(msg, res.message);
        resendBtn.disabled = false;
      });
    });
    mount('Verifica tu correo', null, h('div', { class: 'stack' }, status, form), null);
    (async () => {
      if (!state.token) {
        status.textContent = 'Este enlace no es válido. Escribe tu correo y te enviaremos uno nuevo.';
        form.hidden = false;
        f.email.control.focus();
        return;
      }
      try {
        await api.verifyEmail(state.token);
        go('login', { notice: 'Correo verificado. Ya puedes iniciar sesión.' });
      } catch (err) {
        status.textContent = err instanceof ApiError ? err.message : 'No se pudo verificar. Inténtalo de nuevo.';
        form.hidden = false;
        f.email.control.focus();
      }
    })();
  }

  render(start);
}
