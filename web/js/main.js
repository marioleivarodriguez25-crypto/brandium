// Arranque de la aplicación: navegación lateral y enrutado por hash.
import { h, icon, brandMark, clear } from './dom.js';
import { confirmDialog } from './ui.js';
import * as dashboard from './pages/dashboard.js';
import * as kitchen from './pages/kitchen.js';
import * as recipeEditor from './pages/recipeEditor.js';
import * as inventory from './pages/inventory.js';
import * as purchases from './pages/purchases.js';
import * as finance from './pages/finance.js';
import * as sales from './pages/sales.js';
import * as smartImport from './pages/smartImport.js';
import * as reports from './pages/reports.js';
import * as ai from './pages/ai.js';
import * as purchaseEditor from './pages/purchaseEditor.js';
import * as suppliers from './pages/suppliersTab.js';
import * as settings from './pages/settings.js';
import * as onboarding from './pages/onboarding.js';
import * as help from './pages/help.js';
import * as notifications from './pages/notifications.js';
import * as beta from './pages/beta.js';
import * as plans from './pages/plans.js';
import { showAuth } from './pages/auth.js';
import { api, selectedLocationId, setSelectedLocationId } from './api.js';
import { TENANT_ROLE_LABELS, canTenant, refreshSettings, session, setSession } from './session.js';

const NAV = [
  { id: 'dashboard', label: 'Dashboard', icon: 'dashboard', href: '#/' },
  { id: 'finance', label: 'Finanzas', icon: 'finance', href: '#/finance' },
  { id: 'kitchen', label: 'Brandium Kitchen', icon: 'kitchen', href: '#/kitchen/recipes' },
  { id: 'sales', label: 'Ventas', icon: 'sales', href: '#/sales' },
  { id: 'import', label: 'Importación Inteligente', icon: 'import', href: '#/import' },
  { id: 'inventory', label: 'Inventario', icon: 'inventory', href: '#/inventory' },
  { id: 'purchases', label: 'Compras y proveedores', icon: 'purchases', href: '#/purchases/orders' },
  { id: 'reports', label: 'Informes', icon: 'reports', href: '#/reports' },
  { id: 'ai', label: 'Brandium AI', icon: 'ai', href: '#/ai' },
  { id: 'notifications', label: 'Notificaciones', icon: 'bell', href: '#/notifications' },
  { id: 'plans', label: 'Planes', icon: 'card', href: '#/plans' },
  { id: 'beta', label: 'Beta y opiniones', icon: 'help', href: '#/beta' },
  { id: 'help', label: 'Ayuda', icon: 'help', href: '#/help' },
  { id: 'settings', label: 'Configuración', icon: 'settings', href: '#/settings/business' },
];

const ROUTES = [
  { pattern: /^\/?$/, nav: 'dashboard', title: 'Dashboard', page: (c) => dashboard.mount(c) },
  { pattern: /^\/onboarding\/?$/, nav: null, title: 'Configuración inicial', page: (c) => onboarding.mount(c) },
  { pattern: /^\/notifications\/?$/, nav: 'notifications', title: 'Notificaciones', page: (c) => notifications.mount(c) },
  { pattern: /^\/help\/?$/, nav: 'help', title: 'Ayuda', page: (c) => help.mount(c) },
  { pattern: /^\/beta\/?$/, nav: 'beta', title: 'Beta y opiniones', page: (c) => beta.mount(c) },
  { pattern: /^\/plans\/?$/, nav: 'plans', title: 'Planes', page: (c) => plans.mount(c) },
  { pattern: /^\/kitchen\/?$/, redirect: '#/kitchen/recipes' },
  { pattern: /^\/kitchen\/recipes\/new$/, nav: 'kitchen', title: 'Nueva receta', page: (c) => recipeEditor.mount(c, { id: null }) },
  { pattern: /^\/kitchen\/recipes\/([0-9a-f-]{36})$/, nav: 'kitchen', title: 'Receta', page: (c, m) => recipeEditor.mount(c, { id: m[1] }) },
  { pattern: /^\/kitchen\/(recipes|ingredients|profitability)$/, nav: 'kitchen', title: 'Brandium Kitchen', page: (c, m) => kitchen.mount(c, m[1]) },
  { pattern: /^\/inventory\/?$/, nav: 'inventory', title: 'Inventario', page: (c) => inventory.mount(c) },
  { pattern: /^\/purchases\/?$/, redirect: '#/purchases/orders' },
  { pattern: /^\/purchases\/orders\/new$/, nav: 'purchases', title: 'Nueva compra', page: (c) => purchaseEditor.mount(c, { id: null }) },
  { pattern: /^\/purchases\/orders\/([0-9a-f-]{36})$/, nav: 'purchases', title: 'Compra', page: (c, m) => purchaseEditor.mount(c, { id: m[1] }) },
  { pattern: /^\/purchases\/suppliers\/([0-9a-f-]{36})$/, nav: 'purchases', title: 'Proveedor', page: (c, m) => suppliers.mountDetail(c, { id: m[1] }) },
  { pattern: /^\/purchases\/(orders|suppliers|compare)$/, nav: 'purchases', title: 'Compras y proveedores', page: (c, m) => purchases.mount(c, m[1]) },
  { pattern: /^\/finance\/?$/, redirect: '#/finance/summary' },
  { pattern: /^\/finance\/(summary|entries|deposits)$/, nav: 'finance', title: 'Finanzas', page: (c, m) => finance.mount(c, m[1]) },
  { pattern: /^\/sales\/?$/, nav: 'sales', title: 'Ventas', page: (c) => sales.mount(c) },
  { pattern: /^\/import\/?(ingredients|recipes|products|suppliers|purchase-prices|initial-stock|sales)?$/, nav: 'import', title: 'Importación Inteligente', page: (c, m) => smartImport.mount(c, m[1]) },
  { pattern: /^\/reports\/?(costs|inventory|purchases|movements|result)?$/, nav: 'reports', title: 'Informes', page: (c, m) => reports.mount(c, m[1]) },
  { pattern: /^\/ai\/?(ask|simulate)?$/, nav: 'ai', title: 'Brandium AI', page: (c, m) => ai.mount(c, m[1]) },
  { pattern: /^\/settings\/?$/, redirect: '#/settings/business' },
  { pattern: /^\/settings\/(business|users|companies|locations|account|activity|billing|backup|privacy)$/, nav: 'settings', title: 'Configuración', page: (c, m) => settings.mount(c, m[1]) },
];

const sidebar = document.getElementById('sidebar');
const scrim = document.getElementById('scrim');
const menuBtn = document.getElementById('menu-btn');
const view = document.getElementById('view');
menuBtn.append(icon('menu', { cls: '' }));

// Contador de notificaciones sin leer: se carga al arrancar y al navegar
// (con una pausa mínima entre cargas), nunca con polling agresivo. Fail-open:
// si la petición falla, el badge simplemente no aparece.
let unreadCount = 0;
let lastUnreadFetch = 0;

function patchUnreadBadge() {
  const item = sidebar.querySelector('[data-nav="notifications"]');
  if (!item) return;
  item.querySelector('.nav-badge')?.remove();
  if (unreadCount > 0) {
    item.append(h('span', { class: 'nav-badge', 'aria-label': `${unreadCount} sin leer` }, unreadCount > 99 ? '99+' : String(unreadCount)));
  }
  item.setAttribute('aria-label', unreadCount > 0 ? `Notificaciones, ${unreadCount} sin leer` : 'Notificaciones');
}

async function refreshUnread(force = false) {
  if (!session.user) return;
  const now = Date.now();
  if (!force && now - lastUnreadFetch < 10000) return;
  lastUnreadFetch = now;
  try {
    const res = await api.notifications(1);
    unreadCount = res?.unread ?? 0;
    patchUnreadBadge();
  } catch { /* fail-open: sin badge */ }
}

window.addEventListener('brandium:notifications', (e) => {
  unreadCount = e.detail?.unread ?? 0;
  lastUnreadFetch = Date.now();
  patchUnreadBadge();
});

let sidebarLocations = null;
async function refreshSidebarLocations() {
  if (!session.user) return;
  try {
    const res = await api.locations();
    sidebarLocations = res.locations ?? [];
    // Si el local elegido ya no existe o está desactivado, volver a «todos».
    const sel = selectedLocationId();
    if (sel && !sidebarLocations.some((l) => l.id === sel && l.active)) setSelectedLocationId('');
  } catch { sidebarLocations = null; }
}

let lastNav = null;
function renderSidebar(activeId) {
  lastNav = activeId;
  clear(sidebar);
  sidebar.append(
    h('div', { class: 'brand' }, brandMark(), h('div', { class: 'brand-text' }, h('div', { class: 'brand-name' }, 'Brandium'), h('div', { class: 'brand-tag' }, 'Controla. Comprende. Rentabiliza.'))),
    h(
      'nav',
      { class: 'nav' },
      NAV.map((n) =>
        h('a', { class: 'nav-item', href: n.href, 'data-nav': n.id, 'aria-current': n.id === activeId ? 'page' : null, title: n.label, onClick: closeMenu },
          icon(n.icon), h('span', { class: 'nav-label' }, n.label),
          n.id === 'notifications' && unreadCount > 0
            ? h('span', { class: 'nav-badge', 'aria-label': `${unreadCount} sin leer` }, unreadCount > 99 ? '99+' : String(unreadCount))
            : null,
          n.soon ? h('span', { class: 'nav-soon' }, 'Pronto') : null),
      ),
    ),
    session.user
      ? h('div', { class: 'sidebar-foot user-chip' },
          session.tenant ? h('div', { class: 'user-name tenant-name', title: session.tenant.name }, session.tenant.name) : null,
          session.memberships.length > 1
            ? h('select', {
                class: 'input tenant-select', 'aria-label': 'Empresa activa',
                onChange: async (e) => {
                  try { await api.switchTenant(e.target.value); location.hash = '#/'; location.reload(); }
                  catch { location.reload(); }
                },
              }, session.memberships.map((m) => h('option', { value: m.tenant.id, selected: m.tenant.id === session.tenant?.id ? true : null }, m.tenant.name)))
            : null,
          sidebarLocations && sidebarLocations.filter((l) => l.active).length > 1
            ? h('select', {
                class: 'input tenant-select', 'aria-label': 'Local activo (filtra listados y asigna registros nuevos)',
                title: 'Local activo: filtra ventas, compras, finanzas y fianzas; los registros nuevos se asignan a este local',
                onChange: (e) => { setSelectedLocationId(e.target.value); location.reload(); },
              },
              h('option', { value: '', selected: !selectedLocationId() ? true : null }, 'Todos los locales'),
              sidebarLocations.filter((l) => l.active).map((l) =>
                h('option', { value: l.id, selected: l.id === selectedLocationId() ? true : null },
                  l.isPrimary ? `${l.name} (principal)` : l.name)))
            : null,
          h('a', { class: 'user-name user-link', href: '#/settings/account', title: 'Mi cuenta', onClick: closeMenu }, icon('user', { size: 14, cls: '' }), h('span', { class: 'user-name-text' }, session.user.name)),
          h('div', { class: 'user-role' }, TENANT_ROLE_LABELS[session.tenantRole] ?? session.user.role),
          h('button', { class: 'btn btn-sm btn-ghost logout-btn', type: 'button', title: 'Cerrar sesión', 'aria-label': 'Cerrar sesión', onClick: logout }, icon('arrow', { size: 14, cls: '' }), h('span', { class: 'btn-label' }, 'Cerrar sesión')))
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
    document.title = route.title ? `Brandium · ${route.title}` : 'Brandium · Controla. Comprende. Rentabiliza.';
    refreshUnread();
    return;
  }
  currentHash = location.hash;
  document.title = 'Brandium · Página no encontrada';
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
  refreshSidebarLocations().then(() => { if (started) renderSidebar(lastNav); });
  refreshUnread(true);
  onboardingGate();
}

/**
 * Tras iniciar sesión, si la configuración inicial está pendiente o a medias y
 * el rol puede completarla (propietario/administrador), se abre una sola vez
 * por sesión de navegador. Nunca atrapa: si el usuario navega fuera, no se
 * vuelve a forzar en esta sesión. Fail-open ante cualquier error.
 */
async function onboardingGate() {
  if (!session.user || !canTenant('admin')) return;
  if (currentPath() === '/onboarding') return;
  const key = `brandium:onboarding-gate:${session.tenant?.id ?? 'default'}`;
  try {
    if (sessionStorage.getItem(key)) return;
  } catch { /* sin almacenamiento: se sigue sin forzar */ return; }
  let state;
  try {
    state = await api.onboarding();
  } catch {
    return; // fail-open (404 en servidores sin S5, red, etc.)
  }
  if (state?.status !== 'pending' && state?.status !== 'in_progress') return;
  try { sessionStorage.setItem(key, '1'); } catch { /* sin almacenamiento */ }
  if (currentPath() !== '/onboarding') location.hash = '#/onboarding';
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
