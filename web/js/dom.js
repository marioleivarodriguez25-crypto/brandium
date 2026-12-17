// Utilidades de DOM y formato. Nunca se usa innerHTML con datos del usuario: todo texto entra como nodo de texto.
import { Decimal } from '/shared/engine/index.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function applyAttrs(el, attrs) {
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.setAttribute('class', value);
    // La CSP (style-src 'self') bloquea setAttribute('style'); la asignación por CSSOM sí está permitida.
    else if (key === 'style') el.style.cssText = String(value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value') el.value = value;
    else if (key === 'checked' || key === 'selected' || key === 'disabled' || key === 'hidden') el[key] = Boolean(value);
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else el.setAttribute(key, value === true ? '' : String(value));
  }
}

function appendChildren(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** h('div', { class: 'x', onClick }, 'texto', otroNodo) */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  applyAttrs(el, attrs);
  appendChildren(el, children);
  return el;
}

export function svg(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value !== undefined && value !== null) el.setAttribute(key, String(value));
  }
  appendChildren(el, children);
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

// ───────── Formato (es-ES) ─────────

const eur2 = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const num1 = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const numAuto = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 4 });
const dateFmt = new Intl.DateTimeFormat('es-ES', { day: '2-digit', month: 'short', year: 'numeric' });

const dec = (v) => (v instanceof Decimal ? v : Decimal.parse(v));

/** Importe con 2 decimales y símbolo €. El redondeo se hace con el motor decimal, no con float. */
export function money(v) {
  if (v === null || v === undefined) return '—';
  return eur2.format(Number(dec(v).toFixed(2)));
}

/** Importe unitario con más precisión (p. ej. 0,0030 €/g). Muestra 4 decimales significativos como mínimo 2. */
export function moneyUnit(v) {
  if (v === null || v === undefined) return '—';
  const d = dec(v);
  let dp = 2;
  while (dp < 6 && d.round(dp).sub(d).abs().gt(d.abs().mul('0.005'))) dp += 1;
  return Number(d.toFixed(dp)).toLocaleString('es-ES', { minimumFractionDigits: Math.max(2, dp), maximumFractionDigits: dp }) + ' €';
}

export function pct(v) {
  if (v === null || v === undefined) return '—';
  return num1.format(Number(dec(v).toFixed(1))) + ' %';
}

export function qty(v) {
  if (v === null || v === undefined || v === '') return '—';
  return numAuto.format(Number(dec(v).toFixed(4)));
}

export function dateShort(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : dateFmt.format(d);
}

const dateTimeFmt = new Intl.DateTimeFormat('es-ES', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export function dateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : dateTimeFmt.format(d);
}

/** Fecha YYYY-MM-DD (sin hora ni zona) → "05 dic 2026". */
export function dateOnly(ymd) {
  if (!ymd) return '—';
  const [y, m, d] = ymd.split('-').map(Number);
  return dateFmt.format(new Date(y, m - 1, d));
}

/** Hoy como YYYY-MM-DD en la zona horaria del navegador. */
export function todayYmd() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ───────── Iconos (trazos propios, 24×24) ─────────

const ICONS = {
  dashboard: 'M4 13h6V4H4v9zm0 7h6v-5H4v5zm10 0h6V11h-6v9zm0-16v5h6V4h-6z',
  finance: 'M4 19V5M4 19h16M8 15l3-4 3 2 5-6',
  kitchen: 'M6 3v8a3 3 0 003 3v7M9 3v6M12 3v8a3 3 0 01-3 3M17 3c-2 2-3 4.5-3 7s1 3 3 3v8',
  inventory: 'M3 8l9-5 9 5v8l-9 5-9-5V8zm0 0l9 5 9-5M12 13v8',
  purchases: 'M3 4h2l2.4 11h10.2L20 7H6M9 20a1 1 0 100-2 1 1 0 000 2zm8 0a1 1 0 100-2 1 1 0 000 2z',
  reports: 'M6 3h9l4 4v14H6V3zm9 0v4h4M9 12h7M9 16h7',
  sales: 'M6 3h12v18l-2-1.5L14 21l-2-1.5L10 21l-2-1.5L6 21V3zm3 5h6M9 12h6M9 16h4',
  import: 'M12 3v12m0 0l-4-4m4 4l4-4M4 17v3a1 1 0 001 1h14a1 1 0 001-1v-3',
  ai: 'M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3zm7 11l.9 2.1L22 17l-2.1.9L19 20l-.9-2.1L16 17l2.1-.9L19 14z',
  settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 4.500v5M9 14.500v5',
  menu: 'M4 7h16M4 12h16M4 17h16',
  plus: 'M12 5v14M5 12h14',
  edit: 'M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10 11v6M14 11v6',
  close: 'M6 6l12 12M18 6L6 18',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  bell: 'M6 16v-5a6 6 0 0112 0v5l1.5 3h-15L6 16zm4 5a2 2 0 004 0',
  help: 'M12 21a9 9 0 110-18 9 9 0 010 18zm-1.5-13.5A1.8 1.8 0 1112 11v1.5m0 4h.01',
  user: 'M12 12a4 4 0 100-8 4 4 0 000 8zm-7 8a7 7 0 0114 0',
  check: 'M5 12.5l4.5 4.5L19 7.5',
};

export function icon(name, { size = 20, cls = 'nav-icon' } = {}) {
  return svg(
    'svg',
    { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: cls, 'aria-hidden': 'true' },
    svg('path', { d: ICONS[name] ?? ICONS.dashboard }),
  );
}

export function brandMark(size = 34) {
  return svg(
    'svg',
    { viewBox: '0 0 32 32', width: size, height: size, class: 'brand-mark', 'aria-hidden': 'true' },
    svg('rect', { width: 32, height: 32, rx: 8, fill: '#00D6A3' }),
    svg('path', { d: 'M8 23V14M14 23V9M20 23v-6M26 23V12', stroke: '#101820', 'stroke-width': 3, 'stroke-linecap': 'round', fill: 'none' }),
  );
}
