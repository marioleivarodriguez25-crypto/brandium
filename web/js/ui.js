// Componentes de interfaz reutilizables.
import { Decimal } from '/shared/engine/index.js';
import { api } from './api.js';
import { h, svg, icon, pct } from './dom.js';

// ───────── Toasts ─────────

export function toast(message, kind = 'ok') {
  const box = document.getElementById('toasts');
  const el = h('div', { class: `toast${kind === 'error' ? ' error' : ''}` }, message);
  box.append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
}

// ───────── Diálogos ─────────

/** Abre un <dialog> modal. Devuelve { dialog, close }. ESC y clic en el fondo lo cierran. */
export function openDialog({ title, body, footer, onClose }) {
  const dialog = h('dialog', { 'aria-labelledby': 'dlg-title' });
  const close = () => {
    if (dialog.open) dialog.close();
  };
  dialog.append(
    h('div', { class: 'dialog-head' }, h('h2', { id: 'dlg-title' }, title), h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Cerrar', onClick: close }, icon('close', { size: 18, cls: '' }))),
    h('div', { class: 'dialog-body' }, body),
    footer ? h('div', { class: 'dialog-foot' }, footer) : null,
  );
  dialog.addEventListener('close', () => {
    onClose?.();
    dialog.remove();
  });
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) close();
  });
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, close };
}

/** Confirmación de acciones importantes. Resuelve true/false. */
export function confirmDialog({ title, message, confirmLabel = 'Confirmar', danger = false }) {
  return new Promise((resolve) => {
    let result = false;
    const confirmBtn = h('button', { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, type: 'button' }, confirmLabel);
    const cancelBtn = h('button', { class: 'btn', type: 'button' }, 'Cancelar');
    const { close } = openDialog({
      title,
      body: (Array.isArray(message) ? message : [message]).map((m) => h('p', null, m)),
      footer: [cancelBtn, confirmBtn],
      onClose: () => resolve(result),
    });
    cancelBtn.addEventListener('click', close);
    confirmBtn.addEventListener('click', () => {
      result = true;
      close();
    });
    cancelBtn.focus();
  });
}

// ───────── Estados ─────────

export function emptyArt() {
  return svg(
    'svg',
    { viewBox: '0 0 84 84', class: 'empty-art', fill: 'none', 'aria-hidden': 'true' },
    svg('circle', { cx: 42, cy: 42, r: 40, stroke: '#26353d', 'stroke-width': 2 }),
    svg('path', { d: 'M24 56V44M34 56V32M44 56V40M54 56V26M62 56V36', stroke: 'currentColor', 'stroke-width': 4, 'stroke-linecap': 'round' }),
    svg('path', { d: 'M20 62h44', stroke: '#35474f', 'stroke-width': 2, 'stroke-linecap': 'round' }),
  );
}

export function emptyState({ title, text, actions = [] }) {
  return h('div', { class: 'empty' }, emptyArt(), h('h2', null, title), h('p', null, text), h('div', { class: 'empty-actions' }, actions));
}

export function errorState(err, retry) {
  return h(
    'div',
    { class: 'error-state', role: 'alert' },
    h('h2', null, 'No se han podido cargar los datos'),
    h('p', null, err?.message ?? 'Error desconocido'),
    retry ? h('button', { class: 'btn', type: 'button', onClick: retry }, 'Reintentar') : null,
  );
}

export function loadingState(rows = 3) {
  return h('div', { 'aria-busy': 'true', 'aria-label': 'Cargando' }, Array.from({ length: rows }, () => h('div', { class: 'skeleton sk-line' })));
}

// ───────── Estado del Food Cost ─────────

const WARN_MARGIN_PP = 5;

/** 'good' si Food Cost ≤ objetivo; 'warn' hasta 5 puntos por encima; 'bad' más allá. null sin dato. */
export function foodCostStatus(foodCostPct, targetPct) {
  if (foodCostPct === null || foodCostPct === undefined) return null;
  const fc = Decimal.parse(foodCostPct);
  const target = Decimal.parse(targetPct);
  if (fc.lte(target)) return 'good';
  return fc.lte(target.add(WARN_MARGIN_PP)) ? 'warn' : 'bad';
}

export function foodCostBadge(foodCostPct, targetPct) {
  const s = foodCostStatus(foodCostPct, targetPct);
  if (!s) return h('span', { class: 'badge' }, 'Sin precio');
  return h('span', { class: `badge ${s}` }, pct(foodCostPct));
}

export function statusLabel(s) {
  return s === 'good' ? 'Dentro del objetivo' : s === 'warn' ? 'Algo por encima' : s === 'bad' ? 'Muy por encima' : 'Sin precio';
}

/**
 * Variación de coste de un ingrediente: una subida es MALA (rojo), una bajada BUENA (verde).
 * Menos de 0,05 puntos se muestra como "sin cambio". Null → nada.
 */
export function changeBadge(changePct) {
  if (changePct === null || changePct === undefined) return null;
  const c = Decimal.parse(changePct);
  if (c.abs().lt('0.05')) return h('span', { class: 'badge' }, 'sin cambio');
  const up = c.gt(0);
  return h('span', { class: `badge ${up ? 'bad' : 'good'}`, title: up ? 'El coste ha subido' : 'El coste ha bajado' }, `${up ? '▲' : '▼'} ${c.abs().toFixed(1).replace('.', ',')} %`);
}

export function demoBadge() {
  return h('span', { class: 'badge demo', title: 'Dato de demostración con precios ilustrativos' }, 'Demo');
}

// ───────── Banner de datos de demostración ─────────

export function demoBanner(onChanged) {
  const btn = h('button', { class: 'btn btn-sm', type: 'button' }, 'Borrar datos de demostración');
  btn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Borrar datos de demostración',
      message: [
        'Se eliminarán las recetas e ingredientes de ejemplo que no hayas modificado.',
        'Tus propios datos, y los de demostración que hayas editado, se conservan.',
      ],
      confirmLabel: 'Borrar demo',
      danger: true,
    });
    if (!ok) return;
    try {
      const r = await api.deleteDemo();
      toast(`Eliminados ${r.recipes} recetas y ${r.ingredients} ingredientes de demostración`);
      onChanged();
    } catch (e) {
      toast(e.message, 'error');
    }
  });
  return h(
    'div',
    { class: 'banner' },
    h('div', { class: 'grow' }, h('strong', null, 'Datos de demostración. '), 'Los precios son ilustrativos y no corresponden a ningún proveedor real.'),
    btn,
  );
}

// ───────── Componentes de datos ─────────

export function kpi({ label, value, tone, note }) {
  return h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, label), h('div', { class: `kpi-value num${tone ? ' ' + tone : ''}` }, value), note ? h('div', { class: 'kpi-note' }, note) : null);
}

export function metric({ name, hint, value, tone, big }) {
  return h(
    'div',
    { class: 'metric' },
    h('div', { class: 'metric-name' }, name, hint ? h('small', null, hint) : null),
    h('div', { class: `metric-value num${big ? ' big' : ''}${tone ? ' ' + tone : ''}` }, value),
  );
}

/** Medidor del Food Cost con marca del objetivo. Escala 0–max (por defecto 60 %). */
export function gauge(foodCostPct, targetPct, max = 60) {
  const target = Decimal.parse(targetPct).toNumber();
  const status = foodCostStatus(foodCostPct, targetPct);
  const val = foodCostPct === null ? 0 : Math.min(Decimal.parse(foodCostPct).toNumber(), max);
  const scale = Math.max(max, target * 1.5);
  const fill = h('div', { class: `gauge-fill${status && status !== 'good' ? ' ' + status : ''}` });
  fill.style.width = `${(val / scale) * 100}%`;
  const mark = h('div', { class: 'gauge-target', title: `Objetivo ${pct(targetPct)}` });
  mark.style.left = `${(target / scale) * 100}%`;
  return h('div', null, h('div', { class: 'gauge', role: 'img', 'aria-label': foodCostPct === null ? 'Sin Food Cost' : `Food Cost ${pct(foodCostPct)}, objetivo ${pct(targetPct)}` }, fill, mark), h('div', { class: 'gauge-legend' }, h('span', null, '0 %'), h('span', null, `Objetivo ${pct(targetPct)}`)));
}

/**
 * Barras horizontales. items: [{ label, value: number|null, valueText, target?: number, tone?, href? }]
 * `max` fija la escala; si no se da se usa el mayor valor/objetivo.
 */
export function barChart(items, { max } = {}) {
  const top = max ?? Math.max(1, ...items.flatMap((i) => [i.value ?? 0, i.target ?? 0])) * 1.1;
  return h(
    'div',
    { class: 'bars' },
    items.map((i) => {
      const fill = h('div', { class: `bar-fill${i.value === null ? ' none' : i.tone && i.tone !== 'good' ? ' ' + i.tone : ''}` });
      fill.style.width = i.value === null ? '0' : `${Math.max(1, (i.value / top) * 100)}%`;
      const track = h('div', { class: 'bar-track' }, fill);
      if (i.target !== undefined && i.target !== null) {
        const mark = h('div', { class: 'bar-target', title: `Objetivo ${i.targetText ?? ''}` });
        mark.style.left = `${(i.target / top) * 100}%`;
        track.append(mark);
      }
      return h('div', { class: 'bar-row' }, h('div', { class: 'bar-label', title: i.label }, i.label), track, h('div', { class: `bar-value num${i.value === null ? ' muted' : ''}` }, i.valueText));
    }),
  );
}
