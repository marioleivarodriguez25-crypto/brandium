// Centro de notificaciones (S5): avisos persistentes generados desde hechos
// reales de la empresa (stock, Food Cost, precios, finanzas, suscripción…).
import { api, ApiError } from '../api.js';
import { h, clear, dateTime, icon } from '../dom.js';
import { emptyState, errorState, loadingState, toast } from '../ui.js';

const KIND_LABELS = {
  food_cost: 'Food Cost',
  inventory: 'Inventario',
  finance: 'Finanzas',
  subscription: 'Suscripción',
  invitation: 'Invitaciones',
  admin: 'Administración',
};
const SEVERITY_BADGE = { info: 'info', warn: 'warn', bad: 'bad' };
const SEVERITY_LABEL = { info: 'Aviso', warn: 'Atención', bad: 'Importante' };

/** Solo enlaces internos de la aplicación; cualquier otra cosa no se enlaza. */
const internalLink = (link) => (typeof link === 'string' && link.startsWith('#/') ? link : null);

export function mount(container) {
  container.append(
    h('div', { class: 'page-head' },
      h('div', null,
        h('div', { class: 'eyebrow' }, 'Avisos'),
        h('h1', { class: 'page-title' }, 'Notificaciones'),
        h('p', { class: 'page-sub' }, 'Avisos generados desde los datos reales de tu empresa: stock, Food Cost, precios, finanzas y suscripción.'))),
  );
  const root = h('div', { class: 'stack' }, loadingState(3));
  container.append(root);

  let data = { notifications: [], unread: 0 };
  let filter = 'all'; // all | unread
  let busy = false;

  async function load() {
    clear(root).append(loadingState(3));
    try {
      data = await api.notifications(50);
      draw();
    } catch (e) {
      clear(root).append(errorState(e, load));
    }
  }

  function announceUnread() {
    window.dispatchEvent(new CustomEvent('brandium:notifications', { detail: { unread: data.unread } }));
  }

  async function markOne(n) {
    if (busy || n.readAt) return;
    busy = true;
    try {
      const res = await api.markNotificationRead(n.id);
      n.readAt = new Date().toISOString();
      data.unread = res?.unread ?? Math.max(0, data.unread - 1);
      announceUnread();
      draw();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'No se pudo marcar como leída', 'error');
    } finally {
      busy = false;
    }
  }

  async function markAll() {
    if (busy || data.unread === 0) return;
    busy = true;
    try {
      const res = await api.markAllNotificationsRead();
      const now = new Date().toISOString();
      for (const n of data.notifications) if (!n.readAt) n.readAt = now;
      data.unread = res?.unread ?? 0;
      announceUnread();
      toast('Todas las notificaciones marcadas como leídas');
      draw();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'No se pudieron marcar como leídas', 'error');
    } finally {
      busy = false;
    }
  }

  function item(n) {
    const unread = !n.readAt;
    const link = internalLink(n.link);
    const main = h('div', { class: 'notification-main' },
      h('div', { class: 'notification-head' },
        unread ? h('span', { class: 'unread-dot', 'aria-label': 'Sin leer', title: 'Sin leer' }) : null,
        h('strong', { class: 'notification-title' }, n.title),
        h('span', { class: `badge ${SEVERITY_BADGE[n.severity] ?? ''}` }, SEVERITY_LABEL[n.severity] ?? 'Aviso'),
        KIND_LABELS[n.kind] ? h('span', { class: 'badge' }, KIND_LABELS[n.kind]) : null),
      n.body ? h('p', { class: 'notification-body' }, n.body) : null,
      h('p', { class: 'notification-meta' }, dateTime(n.createdAt), unread ? ' · Sin leer' : ' · Leída'));
    return h('article', { class: `notification${unread ? ' unread' : ''}` },
      main,
      h('div', { class: 'notification-actions no-print' },
        link ? h('a', { class: 'btn btn-sm', href: link, onClick: () => { if (unread) markOne(n); } }, 'Ver', icon('arrow', { size: 14, cls: '' })) : null,
        unread
          ? h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: () => markOne(n) }, icon('check', { size: 14, cls: '' }), 'Marcar leída')
          : null));
  }

  function draw() {
    clear(root);
    const visible = filter === 'unread' ? data.notifications.filter((n) => !n.readAt) : data.notifications;
    const seg = (value, label) => h('button', {
      class: `segmented-btn${filter === value ? ' active' : ''}`, type: 'button',
      'aria-pressed': filter === value ? 'true' : 'false',
      onClick: () => { filter = value; draw(); },
    }, label);
    root.append(h('div', { class: 'toolbar no-print' },
      h('div', { class: 'segmented', role: 'group', 'aria-label': 'Filtro de notificaciones' },
        seg('all', 'Todas'),
        seg('unread', data.unread ? `No leídas (${data.unread})` : 'No leídas')),
      data.unread > 0
        ? h('button', { class: 'btn btn-sm', type: 'button', onClick: markAll }, icon('check', { size: 14, cls: '' }), 'Marcar todas como leídas')
        : null));

    if (data.notifications.length === 0) {
      root.append(emptyState({
        title: 'Sin notificaciones',
        text: 'Cuando algo necesite tu atención —stock bajo, un plato por encima de su objetivo, una subida de precio— aparecerá aquí.',
        actions: [h('a', { class: 'btn btn-primary', href: '#/' }, 'Ir al Dashboard')],
      }));
      return;
    }
    if (visible.length === 0) {
      root.append(h('div', { class: 'notice' }, 'No tienes notificaciones sin leer. ',
        h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: () => { filter = 'all'; draw(); } }, 'Ver todas')));
      return;
    }
    root.append(h('div', { class: 'notification-list' }, visible.map(item)));
  }

  load();
}
