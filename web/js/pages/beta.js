// Beta privada (S8): feedback del establecimiento piloto y estado de activación.
// El feedback es privado de esta empresa; ningún otro establecimiento lo ve.
import { api, ApiError } from '../api.js';
import { h, clear, dateTime } from '../dom.js';
import { emptyState, errorState, loadingState, toast } from '../ui.js';
import { field, select as selectControl, textInput } from '../forms.js';
import {
  FEEDBACK_KINDS, FEEDBACK_KIND_LABELS, FEEDBACK_MODULES, FEEDBACK_MODULE_LABELS,
  FEEDBACK_SEVERITIES, FEEDBACK_SEVERITY_LABELS, FEEDBACK_STATUSES, FEEDBACK_STATUS_LABELS,
} from '/shared/beta.js';

const options = (values, labels) => values.map((v) => ({ value: v, label: labels[v] }));

export function mount(container) {
  container.append(
    h('div', { class: 'page-head' },
      h('div', null,
        h('div', { class: 'eyebrow' }, 'Beta privada'),
        h('h1', { class: 'page-title' }, 'Tu opinión y tu arranque'),
        h('p', { class: 'page-sub' },
          'Cuéntanos qué falla, qué cuesta entender y qué echas en falta. Tus comentarios son privados de tu empresa. ',
          'Abajo ves si tu establecimiento ya está «activado»: configuración hecha, datos reales metidos y uso en días distintos.'))),
  );
  const root = h('div', { class: 'stack' }, loadingState(3));
  container.append(root);

  let feedback = [];
  let canManage = false;
  let metrics = null;
  let busy = false;

  async function load() {
    clear(root).append(loadingState(3));
    try {
      const [list, m] = await Promise.all([api.betaFeedback(), api.betaMetrics()]);
      feedback = list.feedback ?? [];
      canManage = Boolean(list.canManage);
      metrics = m;
      draw();
    } catch (e) {
      clear(root).append(errorState(e, load));
    }
  }

  function form() {
    const kind = selectControl(options(FEEDBACK_KINDS, FEEDBACK_KIND_LABELS), 'problem');
    const moduleSel = selectControl(options(FEEDBACK_MODULES, FEEDBACK_MODULE_LABELS), 'other');
    const severity = selectControl(options(FEEDBACK_SEVERITIES, FEEDBACK_SEVERITY_LABELS), 'medium');
    const satisfaction = selectControl(
      [{ value: '', label: 'Sin valorar' }, ...[1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: `${n} de 5` }))], '');
    const title = textInput('', { placeholder: 'Ej.: No encuentro dónde meter el precio de venta', maxlength: '160' });
    const details = h('textarea', { class: 'input', rows: '4', placeholder: 'Qué intentabas hacer, qué pasó y qué esperabas…' });
    const fields = {
      kind: field({ label: 'Tipo de comentario', control: kind }),
      module: field({ label: 'Módulo', control: moduleSel }),
      severity: field({ label: 'Prioridad', hint: 'Crítica solo si te impide trabajar.', control: severity }),
      satisfaction: field({ label: 'Satisfacción general (opcional)', control: satisfaction }),
      title: field({ label: 'Título', control: title, span2: true }),
      details: field({ label: 'Detalle (opcional)', control: details, span2: true }),
    };
    const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Enviar comentario');
    const el = h('form', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Enviar comentario de la beta'),
      h('p', { class: 'panel-sub' }, 'Problemas, errores, dificultades de uso, mejoras o tu valoración general.'),
      h('div', { class: 'form-grid' }, Object.values(fields).map((f) => f.el)),
      h('div', { class: 'quick-actions' }, submit));
    el.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      submit.disabled = true;
      try {
        await api.createBetaFeedback({
          kind: kind.value, module: moduleSel.value, severity: severity.value,
          title: title.value, details: details.value,
          satisfaction: satisfaction.value === '' ? null : Number(satisfaction.value),
        });
        toast('Comentario enviado. Gracias por probar Brandium.');
        await load();
      } catch (err) {
        toast(err instanceof ApiError ? err.message : 'No se pudo enviar el comentario', 'error');
      } finally {
        busy = false;
        submit.disabled = false;
      }
    });
    return el;
  }

  async function manage(f, patch) {
    if (busy) return;
    busy = true;
    try {
      await api.updateBetaFeedback(f.id, patch);
      toast('Comentario actualizado');
      await load();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'No se pudo actualizar', 'error');
    } finally {
      busy = false;
    }
  }

  function item(f) {
    const controls = canManage
      ? h('div', { class: 'quick-actions no-print' },
          h('label', { class: 'muted' }, 'Estado ',
            h('select', {
              class: 'select', 'aria-label': 'Estado del comentario',
              onChange: (e) => manage(f, { status: e.target.value }),
            }, FEEDBACK_STATUSES.map((s) => h('option', { value: s, selected: s === f.status ? true : null }, FEEDBACK_STATUS_LABELS[s])))),
          h('label', { class: 'muted' }, 'Prioridad ',
            h('select', {
              class: 'select', 'aria-label': 'Prioridad del comentario',
              onChange: (e) => manage(f, { severity: e.target.value }),
            }, FEEDBACK_SEVERITIES.map((s) => h('option', { value: s, selected: s === f.severity ? true : null }, FEEDBACK_SEVERITY_LABELS[s])))))
      : null;
    return h('article', { class: 'notification' },
      h('div', { class: 'notification-main' },
        h('div', { class: 'notification-head' },
          h('strong', { class: 'notification-title' }, f.title),
          h('span', { class: `badge ${f.severity === 'critical' || f.severity === 'high' ? 'bad' : f.severity === 'medium' ? 'warn' : ''}` },
            FEEDBACK_SEVERITY_LABELS[f.severity] ?? f.severity),
          h('span', { class: 'badge' }, FEEDBACK_KIND_LABELS[f.kind] ?? f.kind),
          h('span', { class: 'badge' }, FEEDBACK_MODULE_LABELS[f.module] ?? f.module),
          h('span', { class: 'badge info' }, FEEDBACK_STATUS_LABELS[f.status] ?? f.status)),
        f.details ? h('p', { class: 'notification-body' }, f.details) : null,
        f.resolution ? h('p', { class: 'notification-body' }, `Resolución: ${f.resolution}`) : null,
        h('p', { class: 'notification-meta' },
          dateTime(f.createdAt),
          f.satisfaction ? ` · Satisfacción ${f.satisfaction} de 5` : '')),
      controls);
  }

  function activation() {
    if (!metrics) return null;
    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, metrics.activated ? 'Establecimiento activado' : 'Camino a la activación'),
      h('p', { class: 'panel-sub' }, metrics.definition),
      h('ul', { class: 'help-steps' },
        metrics.checklist.map((c) => h('li', null,
          `${c.done ? 'Hecho' : 'Pendiente'}: ${c.label}${c.value !== undefined ? ` (ahora: ${c.value})` : ''}`))),
      h('p', { class: 'muted help-text' },
        `Ingredientes: ${metrics.counts.ingredients} · Recetas: ${metrics.counts.recipes} (${metrics.counts.pricedRecipes} con precio) · `,
        `Proveedores: ${metrics.counts.suppliers} · Compras: ${metrics.counts.purchases} · Apuntes financieros: ${metrics.counts.financeEntries} · `,
        `Miembros: ${metrics.counts.members}`),
      h('div', { class: 'quick-actions no-print' },
        h('a', { class: 'btn btn-sm', href: '#/onboarding' }, 'Configuración inicial'),
        h('a', { class: 'btn btn-sm', href: '#/kitchen/ingredients' }, 'Ingredientes'),
        h('a', { class: 'btn btn-sm', href: '#/kitchen/recipes' }, 'Recetas'),
        h('a', { class: 'btn btn-sm', href: '#/help' }, 'Ayuda')));
  }

  function draw() {
    clear(root);
    root.append(activation(), form());
    root.append(h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, canManage ? 'Comentarios de tu empresa' : 'Tus comentarios'),
      h('p', { class: 'panel-sub' },
        canManage
          ? 'Como propietario o administrador ves y gestionas todo el feedback de tu empresa. Ninguna otra empresa lo ve.'
          : 'Solo ves tus propios comentarios. Ninguna otra empresa los ve.')));
    if (feedback.length === 0) {
      root.append(emptyState({
        title: 'Todavía no hay comentarios',
        text: 'Cuando algo te cueste o te falte, cuéntalo arriba: es justo lo que la beta necesita saber.',
        actions: [],
      }));
    } else {
      root.append(h('div', { class: 'stack' }, feedback.map(item)));
    }
  }

  load();
}
