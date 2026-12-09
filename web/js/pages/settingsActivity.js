// Registro de actividad: quién hizo qué y cuándo (solo propietario, solo lectura).
import { api } from '../api.js';
import { h, clear, dateTime } from '../dom.js';
import { emptyState, errorState, loadingState } from '../ui.js';

const PAGE = 50;

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  let users = [];
  let rows = [];
  let more = false;
  const filters = { userId: '', q: '' };

  async function fetchRows(before) {
    const page = await api.audit({ limit: PAGE + 1, ...(before ? { before } : {}), ...filters });
    more = page.length > PAGE;
    return page.slice(0, PAGE);
  }

  async function load() {
    try {
      users = users.length ? users : await api.users();
      rows = await fetchRows();
      draw();
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  function draw() {
    const who = h('select', { class: 'select', 'aria-label': 'Usuario' }, h('option', { value: '' }, 'Todos los usuarios'), users.map((u) => h('option', { value: u.id }, u.name)));
    who.value = filters.userId;
    const q = h('input', { class: 'input', type: 'search', placeholder: 'Buscar acción', 'aria-label': 'Buscar', value: filters.q });
    who.addEventListener('change', () => { filters.userId = who.value; load(); });
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { filters.q = q.value.trim(); load(); } });
    clear(root).append(
      h('div', { class: 'toolbar' }, h('div', { class: 'toolbar-filters' }, who, q)),
      h('p', { class: 'muted' }, 'Se anotan los cambios hechos con éxito, los accesos y los intentos fallidos. No se guarda el contenido de lo que se escribe ni las lecturas. El registro no se puede editar ni borrar desde la aplicación.'),
      rows.length === 0
        ? emptyState({ title: 'Sin actividad que mostrar', text: filters.q || filters.userId ? 'Ningún registro coincide con el filtro.' : 'Aquí aparecerá lo que haga el equipo.' })
        : h('div', { class: 'table-wrap' }, h('table', null,
            h('thead', null, h('tr', null, ['Cuándo', 'Quién', 'Qué', 'Detalle'].map((x) => h('th', null, x)))),
            h('tbody', null, rows.map((r) => h('tr', null, h('td', { class: 'num' }, dateTime(r.at)), h('td', null, r.userName), h('td', null, r.action), h('td', { class: 'muted' }, r.detail || (r.entityId ? `Ref. ${r.entityId.slice(0, 8)}` : '—'))))))),
      ...(more ? [h('div', null, h('button', { class: 'btn', type: 'button', onClick: loadMore }, 'Ver más antiguos'))] : []),
    );
  }

  async function loadMore() {
    try {
      rows = rows.concat(await fetchRows(rows[rows.length - 1].id));
      draw();
    } catch (e) {
      clear(root).append(errorState(e, load));
    }
  }

  load();
}
