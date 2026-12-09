// Helpers de formulario: campos con etiqueta, ayuda y error por campo.
import { h } from './dom.js';

let seq = 0;

/**
 * field({ label, hint, control }) → { el, setError(msg) }
 * `control` es el input/select ya creado; se enlaza con la etiqueta y el mensaje de error.
 */
export function field({ label, hint, control, addon, span2 = false }) {
  const id = `f${++seq}`;
  control.id = id;
  const err = h('div', { class: 'error', id: `${id}-err`, role: 'alert', hidden: true });
  const hintEl = hint ? h('div', { class: 'hint', id: `${id}-hint` }, hint) : null;
  const wrapped = addon ? h('div', { class: 'input-group' }, control, h('span', { class: 'input-addon' }, addon)) : control;
  const el = h('div', { class: `field${span2 ? ' span-2' : ''}` }, h('label', { for: id }, label), wrapped, hintEl, err);
  return {
    el,
    control,
    setError(msg) {
      err.hidden = !msg;
      err.textContent = msg ?? '';
      control.classList.toggle('invalid', Boolean(msg));
      if (msg) control.setAttribute('aria-invalid', 'true');
      else control.removeAttribute('aria-invalid');
      control.setAttribute('aria-describedby', [msg ? err.id : null, hintEl ? hintEl.id : null].filter(Boolean).join(' '));
    },
  };
}

export const textInput = (value = '', attrs = {}) => h('input', { class: 'input', type: 'text', value, autocomplete: 'off', ...attrs });
export const decimalInput = (value = '', attrs = {}) => h('input', { class: 'input num', type: 'text', inputmode: 'decimal', value, autocomplete: 'off', ...attrs });

export function select(options, value) {
  const el = h('select', { class: 'select' }, options.map((o) => h('option', { value: o.value }, o.label)));
  el.value = value;
  return el;
}

/** Normaliza coma decimal a punto para enviar a la API ("1,5" → "1.5"). */
export const norm = (s) => String(s ?? '').trim().replace(',', '.');

/** Aplica un mapa {campo: mensaje} a un mapa de campos; devuelve true si había errores. */
export function applyErrors(fields, errors) {
  let any = false;
  for (const [key, f] of Object.entries(fields)) {
    const msg = errors[key] ?? null;
    f.setError(msg);
    if (msg) any = true;
  }
  return any;
}
