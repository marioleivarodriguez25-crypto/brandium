// Brandium AI: asistente basado en reglas. Detecciones · Preguntar · Simular.
// Distingue siempre datos reales, estimaciones y datos que faltan.
import { api, ApiError } from '../api.js';
import { h, clear, money, pct } from '../dom.js';
import { field, decimalInput, select, norm, applyErrors } from '../forms.js';
import { emptyState, errorState, loadingState } from '../ui.js';

const TABS = [
  { id: 'insights', label: 'Qué he detectado', href: '#/ai' },
  { id: 'ask', label: 'Preguntar', href: '#/ai/ask' },
  { id: 'simulate', label: 'Simular', href: '#/ai/simulate' },
];
const BASIS = { real: ['Dato real', 'good'], estimate: ['Estimación', 'warn'], missing: ['Falta dato', 'bad'] };
const SEVERITY = { critical: ['Crítico', 'bad'], warning: ['Atención', 'warn'], info: ['Aviso', 'info'], good: ['Todo en orden', 'good'] };

const basisBadge = (b) => h('span', { class: `badge ${BASIS[b][1]}`, title: { real: 'Registrado o calculado exactamente con datos registrados', estimate: 'Aproximación: no es un dato exacto', missing: 'Falta información para calcularlo' }[b] }, BASIS[b][0]);

function factList(facts) {
  if (!facts.length) return null;
  return h('ul', { class: 'ai-facts' }, facts.map((f) => h('li', null, h('span', { class: 'ai-fact-label' }, f.label), h('span', { class: 'ai-fact-value num' }, f.value), basisBadge(f.basis))));
}

function actionLink(a) {
  return a ? h('a', { class: 'btn btn-sm', href: a.href }, a.label) : null;
}

export function mount(container, tabId) {
  const tab = TABS.find((t) => t.id === tabId) ?? TABS[0];
  container.append(
    h('div', { class: 'page-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Brandium AI'), h('h1', { class: 'page-title' }, 'Tu analista de datos'), h('p', { class: 'page-sub' }, 'Analiza lo que has registrado y te dice qué mirar. Funciona con reglas, no con un modelo de lenguaje: no inventa datos y no cambia nada por su cuenta.'))),
    h('nav', { class: 'tabs', 'aria-label': 'Secciones de Brandium AI' }, TABS.map((t) => h('a', { class: 'tab', href: t.href, 'aria-current': t.id === tab.id ? 'page' : null }, t.label))),
    h('div', { class: 'ai-legend', 'aria-label': 'Leyenda' }, h('span', { class: 'muted' }, 'Cada cifra indica su origen:'), basisBadge('real'), basisBadge('estimate'), basisBadge('missing')),
  );
  const content = h('div', { class: 'stack' });
  container.append(content);
  ({ insights, ask, simulate })[tab.id](content);
}

// ───────────── Detecciones ─────────────

function insights(host) {
  host.append(loadingState());
  const load = async () => {
    try {
      const v = await api.aiInsights();
      clear(host);
      const c = v.coverage;
      host.append(h('div', { class: 'notice' }, `He revisado ${c.recipes} ${c.recipes === 1 ? 'plato' : 'platos'}, ${c.purchases} ${c.purchases === 1 ? 'compra' : 'compras'} y ${c.financeEntries} ${c.financeEntries === 1 ? 'apunte' : 'apuntes'} de ingresos y gastos. Solo veo lo que has registrado.`));
      for (const i of v.insights) {
        const [label, tone] = SEVERITY[i.severity];
        host.append(h('article', { class: `panel ai-insight sev-${i.severity}` },
          h('div', { class: 'ai-insight-head' }, h('span', { class: `badge ${tone}` }, label), h('span', { class: 'muted' }, { kitchen: 'Cocina', inventory: 'Inventario', purchases: 'Compras', finance: 'Finanzas' }[i.area])),
          h('h2', { class: 'ai-insight-title' }, i.title), h('p', null, i.detail), factList(i.facts), i.action ? h('div', { class: 'ai-insight-actions' }, actionLink(i.action)) : null));
      }
    } catch (e) {
      clear(host).append(errorState(e, () => { clear(host).append(loadingState()); load(); }));
    }
  };
  load();
}

// ───────────── Preguntar ─────────────

function answerCard(a) {
  return h('article', { class: 'panel ai-answer' }, h('h2', { class: 'ai-insight-title' }, a.title), a.paragraphs.map((p) => h('p', null, p)), factList(a.facts), actionLink(a.action));
}

function ask(host) {
  const thread = h('div', { class: 'stack', 'aria-live': 'polite' });
  const input = h('input', { class: 'input', type: 'text', maxlength: '300', placeholder: 'Pregunta algo sobre tu negocio…', 'aria-label': 'Tu pregunta', autocomplete: 'off' });
  const send = h('button', { class: 'btn btn-primary', type: 'submit', 'data-ro': '1' }, 'Preguntar');
  const chips = h('div', { class: 'ai-chips' });
  const form = h('form', { class: 'ai-ask', novalidate: true }, input, send);

  async function submit(question) {
    const q = question.trim();
    if (!q) { input.focus(); return; }
    send.disabled = true;
    thread.prepend(h('div', { class: 'ai-question' }, q));
    const slot = h('div', null, loadingState(2));
    thread.children[0].after(slot);
    try {
      const a = await api.aiAsk(q);
      slot.replaceChildren(answerCard(a));
      input.value = '';
    } catch (e) {
      slot.replaceChildren(h('div', { class: 'notice warn' }, e instanceof ApiError ? e.message : 'No he podido responder. Inténtalo de nuevo.'));
    } finally {
      send.disabled = false;
    }
  }
  form.addEventListener('submit', (ev) => { ev.preventDefault(); submit(input.value); });
  api.aiInsights().then((v) => {
    for (const q of v.suggestedQuestions) chips.append(h('button', { class: 'chip', type: 'button', onClick: () => submit(q) }, q));
  }).catch(() => {});
  host.append(h('div', { class: 'panel' }, form, chips, h('p', { class: 'panel-sub', style: 'margin-top:10px' }, 'Entiendo preguntas sobre platos, subidas de precio, existencias, proveedores, gastos y resultado.')), thread);
  input.focus();
}

// ───────────── Simular ─────────────

function scenarioResult(r) {
  const num = (v) => (v === null ? '—' : v);
  return h('div', { class: 'panel stack' },
    h('h2', { class: 'ai-insight-title' }, r.title), r.summary.map((s) => h('p', null, s)), factList(r.facts),
    r.rows.length ? h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, ['Plato', 'Coste por ración', 'Food cost', 'Margen', 'PVP recomendado'].map((t, i) => h('th', { class: i ? 'r' : '' }, t)))),
      h('tbody', null, r.rows.map((x) => h('tr', null,
        h('td', null, x.name, x.crossesTarget ? h('span', { class: 'badge warn', style: 'margin-left:8px' }, 'Supera el objetivo') : null),
        h('td', { class: 'r num' }, `${money(x.costBefore)} → ${money(x.costAfter)}`),
        h('td', { class: 'r num' }, x.foodCostBefore === null ? '—' : `${pct(x.foodCostBefore)} → ${num(x.foodCostAfter === null ? null : pct(x.foodCostAfter))}`),
        h('td', { class: 'r num' }, x.marginBefore === null ? '—' : `${pct(x.marginBefore)} → ${num(x.marginAfter === null ? null : pct(x.marginAfter))}`),
        h('td', { class: 'r num' }, `${money(x.recommendedGrossPrice)}${x.currentGrossPrice ? ` (ahora ${money(x.currentGrossPrice)})` : ''}`)))))) : null,
    h('ul', { class: 'report-notes' }, r.caveats.map((c) => h('li', null, c))));
}

async function simulate(host) {
  host.append(loadingState());
  let ingredients; let recipes;
  try { [ingredients, recipes] = await Promise.all([api.ingredients(), api.recipes()]); } catch (e) { clear(host).append(errorState(e, () => { clear(host); simulate(host); })); return; }
  clear(host);
  if (ingredients.length === 0) { host.append(emptyState({ title: 'Aún no hay nada que simular', text: 'Crea ingredientes y platos en Kitchen y podrás probar cambios de precio sin tocar tus datos.', actions: [h('a', { class: 'btn btn-primary', href: '#/kitchen/ingredients' }, 'Ir a Kitchen')] })); return; }
  const out = h('div', { class: 'stack' });

  const build = ({ title, text, controls, type, idKey }) => {
    const f = { ...controls, changePct: field({ label: 'Variación', control: decimalInput('10', { placeholder: '10' }), addon: '%', hint: 'Usa un valor negativo para una bajada (entre -90 y 500).' }) };
    const run = h('button', { class: 'btn btn-primary', type: 'submit', 'data-ro': '1' }, 'Simular');
    const form = h('form', { class: 'panel stack', novalidate: true }, h('div', null, h('h2', { class: 'panel-title' }, title), h('p', { class: 'panel-sub' }, text)), h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el)), h('div', null, run));
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      applyErrors(f, {});
      const pctValue = norm(f.changePct.control.value);
      if (pctValue === '' || Number.isNaN(Number(pctValue))) { applyErrors(f, { changePct: 'Escribe un número, por ejemplo 10 o -5' }); f.changePct.control.focus(); return; }
      run.disabled = true;
      try {
        const r = await api.aiScenario({ type, [idKey]: f[idKey].control.value, changePct: pctValue });
        clear(out).append(scenarioResult(r));
      } catch (e) {
        if (e instanceof ApiError && e.status === 400 && Object.keys(e.fields).length) applyErrors(f, e.fields);
        else clear(out).append(h('div', { class: 'notice warn' }, e.message));
      } finally { run.disabled = false; }
    });
    return form;
  };

  host.append(
    build({ type: 'ingredient_price', idKey: 'ingredientId', title: 'Si cambia el precio de un ingrediente', text: 'Veo cuánto sube o baja el coste de tus platos y cuáles superarían su food cost objetivo.',
      controls: { ingredientId: field({ label: 'Ingrediente', control: select(ingredients.slice().sort((a, b) => a.name.localeCompare(b.name, 'es')).map((i) => ({ value: i.id, label: i.name })), ingredients[0].id) }) } }),
    recipes.some((r) => r.sellingPriceGross)
      ? build({ type: 'dish_price', idKey: 'recipeId', title: 'Si cambias el precio de venta de un plato', text: 'Calculo su nuevo food cost y margen. No estimo ventas: no sé cuánto vendes ni cómo reaccionaría tu clientela.',
        controls: { recipeId: field({ label: 'Plato', control: select(recipes.filter((r) => r.sellingPriceGross).sort((a, b) => a.name.localeCompare(b.name, 'es')).map((r) => ({ value: r.id, label: `${r.name} (${money(r.sellingPriceGross)})` })), recipes.find((r) => r.sellingPriceGross).id) }) } })
      : h('div', { class: 'notice' }, 'Para simular el precio de un plato, primero define su precio de venta en Kitchen.'),
    out);
}
