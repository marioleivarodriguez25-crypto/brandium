// Arranque de la aplicación: navegación lateral y enrutado por hash.
import { h, icon, brandMark, clear } from './dom.js';
import { confirmDialog } from './ui.js';
import * as dashboard from './pages/dashboard.js';
import * as kitchen from './pages/kitchen.js';
import * as recipeEditor from './pages/recipeEditor.js';
import * as inventory from './pages/inventory.js';
import * as purchases from './pages/purchases.js';
import * as finance from './pages/finance.js';
import * as reports from './pages/reports.js';
import * as ai from './pages/ai.js';
import * as purchaseEditor from './pages/purchaseEditor.js';
import * as suppliers from './pages/suppliersTab.js';
import * as settings from './pages/settings.js';
import { showAuth } from './pages/auth.js';
import { api } from './api.js';
import { TENANT_ROLE_LABELS, refreshSettings, session, setSession } from './session.js';

const NAV = [
  { id: 'dashboard', label: 'Dashboard', icon: 'dashboard', href: '#/' },
  { id: 'finance', label: 'Finanzas', icon: 'finance', href: '#/finance' },
  { id: 'kitchen', label: 'Brandium Kitchen', icon: 'kitchen', href: '#/kitchen/recipes' },
  { id: 'inventory', label: 'Inventario', icon: 'inventory', href: '#/inventory' },
  { id: 'purchases', label: 'Compras y proveedores', icon: 'purchases', href: '#/purchases/orders' },
  { id: 'reports', label: 'Informes', icon: 'reports', href: '#/reports' },
  { id: 'ai', label: 'Brandium AI', icon: 'ai', href: '#/ai' },
  { id: 'settings', label: 'Configuración', icon: 'settings', href: '#/settings/business' },
];

const ROUTES = [
  { pattern: /^\/?$/, nav: 'dashboard', page: (c) => dashboard.mount(c) },
  { pattern: /^\/kitchen\/?$/, redirect: '#/kitchen/recipes' },
  { pattern: /^\/kitchen\/recipes\/new$/, nav: 'kitchen', page: (c) => recipeEditor.mount(c, { id: null }) },
  { pattern: /^\/kitchen\/recipes\/([0-9a-f-]{36})$/, nav: 'kitchen', page: (c, m) => recipeEditor.mount(c, { id: m[1] }) },
  { pattern: /^\/kitchen\/(recipes|ingredients|profitability)$/, nav: 'kitchen', page: (c, m) => kitchen.mount(c, m[1]) },
  { pattern: /^\/inventory\/?$/, nav: 'inventory', page: (c) => inventory.mount(c) },
  { pattern: /^\/purchases\/?$/, redirect: '#/purchases/orders' },
  { pattern: /^\/purchases\/orders\/new$/, nav: 'purchases', page: (c) => purchaseEditor.mount(c, { id: null }) },
  { pattern: /^\/purchases\/orders\/([0-9a-f-]{36})$/, nav: 'purchases', page: (c, m) => purchaseEditor.mount(c, { id: m[1] }) },
  { pattern: /^\/purchases\/suppliers\/([0-9a-f-]{36})$/, nav: 'purchases', page: (c, m) => suppliers.mountDetail(c, { id: m[1] }) },
  { pattern: /^\/purchases\/(orders|suppliers|compare)$/, nav: 'purchases', page: (c, m) => purchases.mount(c, m[1]) },
  { pattern: /^\/finance\/?$/, redirect: '#/finance/summary' },
  { pattern: /^\/finance\/(summary|entries)$/, nav: 'finance', page: (c, m) => finance.mount(c, m[1]) },
  { pattern: /^\/reports\/?(costs|inventory|purchases|movements|result)?$/, nav: 'reports', page: (c, m) => reports.mount(c, m[1]) },
  { pattern: /^\/ai\/?(ask|simulate)?$/, nav: 'ai', page: (c, m) => ai.mount(c, m[1]) },
  { pattern: /^\/settings\/?$/, redirect: '#/settings/business' },
  { pattern: /^\/settings\/(business|users|companies|account|activity|billing|backup)$/, nav: 'settings', page: (c, m) => settings.mount(c, m[1]) },
];

const sidebar = document.getElementById('sidebar');
const scrim = document.getElementById('scrim');
const menuBtn = document.getElementById('menu-btn');
const view = document.getElementById('view');
menuBtn.append(icon('menu', { cls: '' }));

function renderSidebar(activeId) {
  clear(sidebar);
  sidebar.append(
    h('div', { class: 'brand' }, brandMark(), h('div', { class: 'brand-text' }, h('div', { class: 'brand-name' }, 'Brandium'), h('div', { class: 'brand-tag' }, 'Controla. Comprende. Rentabiliza.'))),
    h(
      'nav',
      { class: 'nav' },
      NAV.map((n) =>
        h('a', { class: 'nav-item', href: n.href, 'aria-current': n.id === activeId ? 'page' : null, title: n.label, onClick: closeMenu }, icon(n.icon), h('span', { class: 'nav-label' }, n.label), n.soon ? h('span', { class: 'nav-soon' }, 'Pronto') : null),
      ),
    ),
    session.user
      ? h('div', { class: 'sidebar-foot user-chip' },
          session.tenant ? h('div', { class: 'user-name' }, session.tenant.name) : null,
          session.memberships.length > 1
            ? h('select', {
                class: 'input tenant-select', 'aria-label': 'Empresa activa',
                onChange: async (e) => {
                  try { await api.switchTenant(e.target.value); location.hash = '#/'; location.reload(); }
                  catch { location.reload(); }
                },
              }, session.memberships.map((m) => h('option', { value: m.tenant.id, selected: m.tenant.id === session.tenant?.id ? true : null }, m.tenant.name)))
            : null,
          h('div', { class: 'user-name' }, session.user.name),
          h('div', { class: 'user-role' }, TENANT_ROLE_LABELS[session.tenantRole] ?? session.user.role),
          h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: logout }, 'Cerrar sesión'))
      : h('div', { class: 'sidebar-foot' }, 'Fase 7 · Configuración'),
  );
}

function openMenu() {
  sidebar.classList.add('open');
  scrim.hidden = false;
  menuBtn.setAttribute('aria-expanded', 'true');
}
function closeMenu() {
  sidebar.classList.remove('open');
  scrim.hidden = true;
  menuBtn.setAttribute('aria-expanded', 'false');
}
menuBtn.addEventListener('click', () => (sidebar.classList.contains('open') ? closeMenu() : openMenu()));
scrim.addEventListener('click', closeMenu);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeMenu();
});

// ───────── Enrutado ─────────

let controller = null; // { dirty(): boolean, markClean() } de la página actual
let currentHash = null;
let suppress = false;

function currentPath() {
  const raw = location.hash.replace(/^#/, '');
  return raw === '' ? '/' : raw.split('?')[0];
}

let started = false;

function render() {
  if (!started) return;
  const path = currentPath();
  for (const route of ROUTES) {
    const m = route.pattern.exec(path);
    if (!m) continue;
    if (route.redirect) {
      location.replace(route.redirect);
      return;
    }
    currentHash = location.hash;
    renderSidebar(route.nav);
    const container = h('div');
    view.replaceChildren(container);
    controller = route.page(container, m) ?? null;
    window.scrollTo(0, 0);
    view.focus({ preventScroll: true });
    document.title = 'Brandium · Controla. Comprende. Rentabiliza.';
    return;
  }
  currentHash = location.hash;
  renderSidebar(null);
  controller = null;
  view.replaceChildren(h('div', { class: 'empty' }, h('h2', null, 'Página no encontrada'), h('p', null, 'La dirección no existe en Brandium.'), h('a', { class: 'btn btn-primary', href: '#/' }, 'Ir al Dashboard')));
}

window.addEventListener('hashchange', () => {
  if (suppress) {
    suppress = false;
    return;
  }
  if (controller?.dirty?.()) {
    // Evita perder cambios sin guardar: vuelve atrás y pregunta.
    const target = location.hash;
    suppress = true;
    location.hash = currentHash ?? '#/';
    confirmDialog({
      title: 'Cambios sin guardar',
      message: controller.leaveMessage ?? 'Si sales ahora perderás los cambios de esta receta.',
      confirmLabel: 'Salir sin guardar',
      danger: true,
    }).then((leave) => {
      if (leave) {
        controller.markClean?.();
        location.hash = target;
      }
    });
    return;
  }
  render();
});

window.addEventListener('beforeunload', (e) => {
  if (controller?.dirty?.()) {
    e.preventDefault();
    e.returnValue = '';
  }
});

async function logout() {
  try { await api.logout(); } catch { /* si falla, igualmente se recarga */ }
  location.hash = '#/';
  location.reload();
}

// Una sesión caducada o retirada en mitad del trabajo devuelve a la pantalla de acceso.
let reloading = false;
window.addEventListener('brandium:auth', () => {
  if (reloading || !started) return;
  reloading = true;
  try { sessionStorage.setItem('brandium:notice', 'Tu sesión ha terminado. Vuelve a iniciar sesión.'); } catch { /* sin almacenamiento */ }
  location.reload();
});

function startApp() {
  document.getElementById('auth').hidden = true;
  document.getElementById('app').hidden = false;
  started = true;
  render();
}

async function boot() {
  let st;
  try {
    st = await api.authStatus();
  } catch (e) {
    if (e.status === 404) return startApp(); // servidor sin cuentas (solo desarrollo)
    document.getElementById('auth').hidden = false;
    document.getElementById('auth').replaceChildren(h('div', { class: 'auth-screen' }, h('div', { class: 'auth-card' }, h('h1', { class: 'auth-title' }, 'No se pudo conectar'), h('p', { class: 'muted' }, e.message), h('button', { class: 'btn btn-primary', type: 'button', onClick: () => location.reload() }, 'Reintentar'))));
    return;
  }
  // Los enlaces de correo (verificar/restablecer) abren su pantalla aunque haya
  // sesión de otra cuenta en este navegador.
  const authLink = /^#\/(verify-email|reset-password)(\?|$)/.test(location.hash);
  if (st.user && !authLink) {
    setSession(st);
    await refreshSettings();
    return startApp();
  }
  let notice = '';
  try { notice = sessionStorage.getItem('brandium:notice') ?? ''; sessionStorage.removeItem('brandium:notice'); } catch { /* sin almacenamiento */ }
  const root = document.getElementById('auth');
  root.hidden = false;
  showAuth(root, { setupRequired: st.setupRequired, notice }, async (res) => {
    setSession(res?.user ? res : { user: res });
    await refreshSettings();
    startApp();
  });
}

boot();
