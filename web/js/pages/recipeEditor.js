// Editor de receta: formulario + calculadora en vivo + simulador de precios.
// Todos los números se calculan con el motor decimal compartido (mismas fórmulas que el servidor).
import { session } from '../session.js';
import { api, ApiError } from '../api.js';
import { Decimal, UNITS, compatibleUnits, lineCost, analyzeRecipe, priceMetrics, grossPrice } from '/shared/engine/index.js';
import { validateRecipeInput, VAT_RATES } from '/shared/validation.js';
import { h, clear, icon, money, moneyUnit, pct } from '../dom.js';
import { field, textInput, decimalInput, select, norm } from '../forms.js';
import { confirmDialog, demoBadge, emptyState, errorState, foodCostStatus, gauge, loadingState, metric, statusLabel, toast } from '../ui.js';

const CATEGORIES = ['Desayunos', 'Tapas', 'Entrantes', 'Principales', 'Postres', 'Bebidas', 'Otros'];
const dec = (s) => Decimal.tryParse(norm(s));

export function mount(container, { id }) {
  const root = h('div', null, loadingState());
  container.append(root);
  let dirty = false;

  (async () => {
    try {
      const [ingredients, recipe] = await Promise.all([api.ingredients(), id ? api.recipe(id) : Promise.resolve(null)]);
      clear(root);
      if (ingredients.length === 0) {
        root.append(
          emptyState({
            title: 'Primero necesitas ingredientes',
            text: 'Una receta se compone de ingredientes con su precio. Crea al menos uno para empezar a calcular el coste de tu plato.',
            actions: [h('a', { class: 'btn btn-primary', href: '#/kitchen/ingredients?new' }, 'Crear un ingrediente')],
          }),
        );
        return;
      }
      build(root, ingredients, recipe, (d) => (dirty = d), () => dirty);
    } catch (e) {
      clear(root).append(e instanceof ApiError && e.status === 404 ? emptyState({ title: 'Receta no encontrada', text: 'Puede que se haya eliminado.', actions: [h('a', { class: 'btn btn-primary', href: '#/kitchen/recipes' }, 'Volver a recetas')] }) : errorState(e, () => location.reload()));
    }
  })();

  return { dirty: () => dirty, markClean: () => (dirty = false) };
}

function build(root, ingredients, recipe, setDirty, isDirty) {
  const byId = new Map(ingredients.map((i) => [i.id, i]));
  const isNew = recipe === null;

  const state = {
    name: recipe?.name ?? '',
    category: recipe?.category ?? '',
    description: recipe?.description ?? '',
    servings: String(recipe?.servings ?? 1),
    vatRatePct: recipe?.vatRatePct ?? session.settings.defaultVatPct,
    sellingPriceGross: recipe?.sellingPriceGross ?? '',
    targetFoodCostPct: recipe?.targetFoodCostPct ?? session.settings.defaultTargetFoodCostPct,
    lines: (recipe?.lines ?? []).map((l) => ({ ingredientId: l.ingredientId, quantity: l.quantity, unit: l.unit })),
  };
  const snapshot = () => JSON.stringify(state);
  let saved = snapshot();
  const touch = () => setDirty(snapshot() !== saved);

  // ───── Cálculo en vivo ─────
  function compute() {
    const servings = /^\d+$/.test(state.servings.trim()) ? Number(state.servings) : 0;
    const vat = dec(state.vatRatePct);
    const target = dec(state.targetFoodCostPct);
    if (servings < 1 || !vat || !target || target.lte(0) || target.gt(100)) return { valid: false };
    const lines = [];
    const lineCosts = state.lines.map((l) => {
      const ing = byId.get(l.ingredientId);
      const q = dec(l.quantity);
      if (!ing || !q || q.isNegative()) return null;
      const ln = { quantity: q, unit: l.unit, ingredientCostPerUnit: Decimal.parse(ing.costPerUnit), ingredientUnit: ing.consumptionUnit };
      lines.push(ln);
      return lineCost(ln);
    });
    const price = dec(state.sellingPriceGross);
    const m = analyzeRecipe({ lines, servings, vatPct: vat, sellingPriceGross: price && price.gt(0) ? price : null, targetFoodCostPct: target });
    return { valid: true, m, lineCosts, vat, target, servings, empty: lines.length === 0 };
  }

  // ───── Cabecera ─────
  const title = h('h1', { class: 'page-title' }, isNew ? 'Nueva receta' : state.name || 'Receta', ' ', recipe?.isDemo ? demoBadge() : null);
  const unsaved = h('span', { class: 'unsaved', hidden: true }, '● Cambios sin guardar');

  // ───── Campos generales ─────
  const f = {
    name: field({ label: 'Nombre del plato', control: textInput(state.name, { maxlength: 120, placeholder: 'Ej.: Tortilla de patatas' }), span2: true }),
    category: field({ label: 'Categoría', control: textInput(state.category, { list: 'rcat-list', maxlength: 60, placeholder: 'Ej.: Tapas' }) }),
    servings: field({ label: 'Número de raciones', hint: 'Cuántas raciones salen de esta receta', control: decimalInput(state.servings, { inputmode: 'numeric' }) }),
    description: field({ label: 'Descripción (opcional)', control: h('textarea', { class: 'textarea', maxlength: 1000, rows: 2 }), span2: true }),
    vatRatePct: field({ label: 'IVA de venta', hint: 'Solo para separar el IVA del precio; no afecta al coste', control: select(VAT_RATES.map((v) => ({ value: v, label: `${v} %` })), state.vatRatePct) }),
    targetFoodCostPct: field({ label: 'Food Cost objetivo', hint: 'Qué % del precio sin IVA quieres gastar en ingredientes', control: decimalInput(state.targetFoodCostPct), addon: '%' }),
    sellingPriceGross: field({ label: 'Precio de venta actual (con IVA)', hint: 'Déjalo vacío si aún no tiene precio', control: decimalInput(state.sellingPriceGross, { placeholder: '0,00' }), addon: '€', span2: true }),
  };
  f.description.control.value = state.description;
  const bind = (key, input = f[key].control) =>
    input.addEventListener('input', () => {
      state[key] = input.value;
      f[key].setError(null);
      touch();
      refresh();
      if (key === 'name') title.firstChild.textContent = state.name || (isNew ? 'Nueva receta' : 'Receta');
    });
  Object.keys(f).forEach((k) => bind(k));

  // ───── Líneas de ingredientes ─────
  const linesHost = h('div', { class: 'lines' });
  const lineCostCells = [];
  const lineErrors = {};

  function unitsFor(ingredientId) {
    const ing = byId.get(ingredientId);
    return ing ? compatibleUnits(ing.consumptionUnit) : [];
  }

  function drawLines() {
    clear(linesHost);
    lineCostCells.length = 0;
    if (state.lines.length === 0) {
      linesHost.append(h('div', { class: 'notice' }, 'Todavía no hay ingredientes. Añade el primero para empezar a calcular el coste.'));
    } else {
      linesHost.append(h('div', { class: 'line line-head' }, h('span', null, 'Ingrediente'), h('span', null, 'Cantidad'), h('span', null, 'Unidad'), h('span', { style: 'text-align:right' }, 'Coste'), h('span')));
    }
    state.lines.forEach((l, idx) => {
      const used = new Set(state.lines.map((x, j) => (j === idx ? null : x.ingredientId)));
      const ingSel = select([{ value: '', label: 'Elige un ingrediente…' }, ...ingredients.filter((i) => !used.has(i.id)).map((i) => ({ value: i.id, label: i.name }))], l.ingredientId);
      ingSel.setAttribute('aria-label', `Ingrediente ${idx + 1}`);
      const qty = decimalInput(l.quantity, { 'aria-label': `Cantidad ${idx + 1}`, placeholder: '0' });
      const units = unitsFor(l.ingredientId);
      const unitSel = select((units.length ? units : ['g']).map((u) => ({ value: u, label: UNITS[u].symbol })), l.unit);
      unitSel.setAttribute('aria-label', `Unidad ${idx + 1}`);
      unitSel.disabled = units.length === 0;
      const cost = h('div', { class: 'line-cost num l-cost' }, '—');
      lineCostCells[idx] = cost;
      ingSel.addEventListener('change', () => {
        l.ingredientId = ingSel.value;
        const ing = byId.get(l.ingredientId);
        l.unit = ing ? ing.consumptionUnit : 'g';
        delete lineErrors[idx];
        touch();
        drawLines();
        refresh();
      });
      qty.addEventListener('input', () => {
        l.quantity = qty.value;
        qty.classList.remove('invalid');
        touch();
        refresh();
      });
      unitSel.addEventListener('change', () => {
        l.unit = unitSel.value;
        touch();
        refresh();
      });
      ingSel.classList.add('l-ing');
      const row = h('div', { class: 'line' }, ingSel, qty, unitSel, cost, h('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': `Quitar ingrediente ${idx + 1}`, onClick: () => { state.lines.splice(idx, 1); touch(); drawLines(); refresh(); } }, icon('trash', { size: 16, cls: '' })));
      if (lineErrors[idx]) {
        ingSel.classList.toggle('invalid', Boolean(lineErrors[idx].ingredientId));
        qty.classList.toggle('invalid', Boolean(lineErrors[idx].quantity));
        row.append(h('div', { class: 'line-error', role: 'alert' }, Object.values(lineErrors[idx]).join('. ')));
      }
      linesHost.append(row);
    });
  }

  const addBtn = h('button', {
    class: 'btn', type: 'button',
    onClick: () => {
      const free = ingredients.find((i) => !state.lines.some((l) => l.ingredientId === i.id));
      if (!free) return toast('Ya has añadido todos tus ingredientes. Crea más en la pestaña Ingredientes.', 'error');
      state.lines.push({ ingredientId: '', quantity: '', unit: 'g' });
      touch();
      drawLines();
      linesHost.querySelector('.line:last-of-type select')?.focus();
    },
  }, icon('plus', { size: 16, cls: '' }), 'Añadir ingrediente');
  const linesError = h('div', { class: 'error field', role: 'alert', hidden: true, style: 'color:var(--red);font-size:12.5px' });

  // ───── Panel de resultados + simulador ─────
  const results = h('div', { class: 'panel' });
  const sim = h('div', { class: 'panel' });
  let simPrice = null; // PVP con IVA que se está simulando (texto)
  let simTouched = false;

  function refresh() {
    const c = compute();
    // costes por línea
    state.lines.forEach((l, idx) => {
      const cell = lineCostCells[idx];
      if (cell) cell.textContent = c.valid && c.lineCosts[idx] ? money(c.lineCosts[idx].toString()) : '—';
    });
    unsaved.hidden = !isDirty();
    drawResults(c);
    drawSim(c);
  }

  function drawResults(c) {
    clear(results);
    results.append(h('div', { class: 'panel-title' }, 'Coste y rentabilidad'), h('p', { class: 'panel-sub' }, 'Se recalcula al instante con lo que escribes.'));
    if (!c.valid) {
      results.append(h('div', { class: 'notice warn' }, 'Revisa las raciones, el Food Cost objetivo y el IVA para ver el cálculo.'));
      return;
    }
    if (c.empty) {
      results.append(h('div', { class: 'notice' }, 'Añade ingredientes con su cantidad para ver el coste del plato.'));
      return;
    }
    const m = c.m;
    results.append(
      h('div', { class: 'metric-list' },
        metric({ name: 'Coste total de la receta', hint: 'Suma del coste de cada ingrediente', value: money(m.totalCost.toString()) }),
        metric({ name: 'Coste por ración', hint: `Coste total ÷ ${c.servings} ración${c.servings === 1 ? '' : 'es'}`, value: money(m.costPerServing.toString()), big: true }),
        metric({ name: 'Precio recomendado (sin IVA)', hint: `Coste por ración ÷ ${pct(c.target.toString())}`, value: money(m.recommendedNetPrice.toString()) }),
        metric({ name: 'Precio recomendado (con IVA)', hint: `Con IVA del ${c.vat.toString()} %`, value: money(m.recommendedGrossPrice.toString()), tone: 'good', big: true }),
      ),
    );
    results.append(h('div', { class: 'divider' }));
    if (!m.current) {
      results.append(h('div', { class: 'notice' }, 'Esta receta no tiene precio de venta, así que no se puede calcular el Food Cost ni el margen. Usa el simulador de abajo para probar un precio.'));
      return;
    }
    const cur = m.current;
    const status = foodCostStatus(cur.foodCostPct?.toString() ?? null, c.target.toString());
    results.append(
      h('div', { class: 'metric-list' },
        metric({ name: 'Food Cost', hint: 'Coste por ración ÷ precio sin IVA', value: pct(cur.foodCostPct?.toString() ?? null), tone: status, big: true }),
      ),
      gauge(cur.foodCostPct?.toString() ?? null, c.target.toString()),
      h('p', { class: 'explain', style: 'margin-top:8px' }, statusLabel(status)),
      h('div', { class: 'metric-list', style: 'margin-top:12px' },
        metric({ name: 'Precio de venta sin IVA', hint: `IVA: ${money(cur.vatAmount.toString())}`, value: money(cur.netPrice.toString()) }),
        metric({ name: 'Margen bruto por ración', hint: 'Precio sin IVA − coste por ración', value: money(cur.grossMarginPerServing.toString()) }),
        metric({ name: 'Margen bruto %', hint: 'Margen bruto ÷ precio sin IVA', value: pct(cur.grossMarginPct?.toString() ?? null) }),
      ),
      h('p', { class: 'explain', style: 'margin-top:10px' }, 'Es margen bruto sobre ingredientes: aún no descuenta personal, alquiler ni otros gastos.'),
    );
  }

  function drawSim(c) {
    // El input conserva el foco si ya existe: solo se reconstruye el cuerpo cuando cambia el contexto.
    clear(sim);
    sim.append(h('div', { class: 'panel-title' }, 'Simulador de precios'), h('p', { class: 'panel-sub' }, 'Prueba precios sin tocar el de la receta. Solo cambia si pulsas "Guardar este precio".'));
    if (!c.valid || c.empty) {
      sim.append(h('div', { class: 'notice' }, 'Añade ingredientes para poder simular precios.'));
      return;
    }
    const m = c.m;
    if (simPrice === null || !simTouched) {
      const base = m.current ? m.current.grossPrice : m.recommendedGrossPrice;
      simPrice = base.toFixed(2);
    }
    const sp = dec(simPrice);
    const maxPrice = Math.max(5, Math.ceil(m.recommendedGrossPrice.toNumber() * 3), Math.ceil((m.current?.grossPrice.toNumber() ?? 0) * 2));
    const input = decimalInput(simPrice, { 'aria-label': 'Precio de venta simulado con IVA' });
    const slider = h('input', { type: 'range', min: '0', max: String(maxPrice), step: '0.05', value: String(sp ? Math.min(sp.toNumber(), maxPrice) : 0), 'aria-label': 'Ajustar precio simulado' });
    const out = h('div');
    const update = () => {
      clear(out);
      const p = dec(simPrice);
      if (!p || p.isNegative()) {
        out.append(h('div', { class: 'notice warn' }, 'Escribe un precio válido.'));
        return;
      }
      if (p.isZero()) {
        out.append(h('div', { class: 'notice warn' }, 'Con precio 0 no hay Food Cost ni margen porcentual.'));
        return;
      }
      const s = priceMetrics(m.costPerServing, p, c.vat);
      const status = foodCostStatus(s.foodCostPct?.toString() ?? null, c.target.toString());
      const cur = m.current;
      const delta = (now, before, goodWhenUp, fmt) => {
        if (!before) return null;
        const d = now.sub(before);
        if (d.abs().lt('0.005')) return h('span', { class: 'delta flat' }, 'sin cambio');
        const up = d.gt(0);
        return h('span', { class: `delta ${up === goodWhenUp ? 'good' : 'bad'}` }, `${up ? '▲' : '▼'} ${fmt(d.abs())}`);
      };
      out.append(
        h('div', { class: 'metric-list' },
          metric({ name: 'Food Cost', value: h('span', null, pct(s.foodCostPct?.toString() ?? null), cur?.foodCostPct ? delta(s.foodCostPct, cur.foodCostPct, false, (d) => `${d.toFixed(1).replace('.', ',')} pp`) : null), tone: status, big: true }),
        ),
        gauge(s.foodCostPct?.toString() ?? null, c.target.toString()),
        h('div', { class: 'metric-list', style: 'margin-top:8px' },
          metric({ name: 'Precio sin IVA', value: money(s.netPrice.toString()) }),
          metric({ name: 'Beneficio bruto por ración', hint: 'Lo que te queda tras los ingredientes', value: h('span', null, money(s.grossMarginPerServing.toString()), cur ? delta(s.grossMarginPerServing, cur.grossMarginPerServing, true, (d) => money(d.toString())) : null) }),
          metric({ name: 'Margen bruto %', value: h('span', null, pct(s.grossMarginPct?.toString() ?? null), cur?.grossMarginPct ? delta(s.grossMarginPct, cur.grossMarginPct, true, (d) => `${d.toFixed(1).replace('.', ',')} pp`) : null) }),
        ),
      );
      if (!cur) out.append(h('p', { class: 'explain', style: 'margin-top:8px' }, 'Esta receta aún no tiene precio, por eso no hay comparación.'));
    };
    const setSim = (val, fromInput) => {
      simPrice = val;
      simTouched = true;
      if (!fromInput) input.value = val;
      const n = dec(val);
      if (n) slider.value = String(Math.min(n.toNumber(), maxPrice));
      update();
    };
    input.addEventListener('input', () => setSim(input.value, true));
    slider.addEventListener('input', () => setSim(Decimal.parse(slider.value).toFixed(2), false));
    update();

    const useRec = h('button', { class: 'btn btn-sm', type: 'button', onClick: () => setSim(m.recommendedGrossPrice.round(2).toFixed(2), false) }, `Precio recomendado (${money(m.recommendedGrossPrice.toString())})`);
    const useRound = h('button', { class: 'btn btn-sm', type: 'button', onClick: () => setSim(roundUp(m.recommendedGrossPrice).toFixed(2), false) }, 'Redondear al alza');
    const reset = h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: () => { simTouched = false; refresh(); } }, 'Volver al precio actual');
    const saveBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button', onClick: () => applyPrice(simPrice) }, 'Guardar este precio');

    sim.append(h('div', { class: 'field' }, h('label', null, 'Precio de venta simulado (con IVA)'), h('div', { class: 'input-group' }, input, h('span', { class: 'input-addon' }, '€'))), h('div', { style: 'margin:14px 0' }, slider), out, h('div', { class: 'pill-btns' }, useRec, useRound, reset, saveBtn));
  }

  function roundUp(p) {
    // Siguiente múltiplo de 0,10 € por encima (o igual) al precio: precio "de carta".
    const tenths = p.mul(10);
    const nearest = tenths.round(0);
    return (nearest.lt(tenths) ? nearest.add(1) : nearest).div(10);
  }

  async function applyPrice(value) {
    const n = dec(value);
    if (!n || n.isNegative() || n.isZero()) return toast('Escribe un precio de venta válido', 'error');
    state.sellingPriceGross = n.toString();
    f.sellingPriceGross.control.value = n.toFixed(2);
    touch();
    if (isNew) {
      refresh();
      return toast('Precio aplicado a la receta. Guárdala para conservarlo.');
    }
    await save(true);
  }

  // ───── Guardar / eliminar ─────
  const saveMain = h('button', { class: 'btn btn-primary', type: 'button', onClick: () => save(false) }, isNew ? 'Crear receta' : 'Guardar receta');

  function payload() {
    return {
      name: state.name,
      description: state.description,
      category: state.category,
      servings: state.servings.trim(),
      vatRatePct: state.vatRatePct,
      sellingPriceGross: norm(state.sellingPriceGross) === '' ? null : norm(state.sellingPriceGross),
      targetFoodCostPct: norm(state.targetFoodCostPct),
      lines: state.lines.map((l) => ({ ingredientId: l.ingredientId, quantity: norm(l.quantity), unit: l.unit })),
    };
  }

  function showErrors(errors) {
    Object.values(f).forEach((x) => x.setError(null));
    Object.keys(lineErrors).forEach((k) => delete lineErrors[k]);
    linesError.hidden = true;
    for (const [key, msg] of Object.entries(errors)) {
      if (f[key]) f[key].setError(msg);
      else if (key === 'lines') {
        linesError.hidden = false;
        linesError.textContent = msg;
      } else {
        const m = /^lines\.(\d+)\.(\w+)$/.exec(key);
        if (m) (lineErrors[Number(m[1])] ??= {})[m[2]] = msg;
      }
    }
    drawLines();
    refresh();
    (root.querySelector('.invalid') ?? linesError).scrollIntoView?.({ block: 'center' });
    root.querySelector('.invalid')?.focus();
  }

  async function save(priceOnly) {
    const data = payload();
    const ingUnits = new Map(ingredients.map((i) => [i.id, i.consumptionUnit]));
    const local = validateRecipeInput(data, ingUnits);
    if (!local.ok) return showErrors(local.errors);
    saveMain.disabled = true;
    try {
      const out = isNew ? await api.createRecipe(data) : await api.updateRecipe(recipe.id, data);
      saved = snapshot();
      setDirty(false);
      toast(priceOnly ? 'Precio guardado' : isNew ? 'Receta creada' : 'Receta guardada');
      if (isNew) location.hash = `#/kitchen/recipes/${out.id}`;
      else {
        recipe = out;
        saveMain.disabled = false;
        refresh();
      }
    } catch (e) {
      saveMain.disabled = false;
      if (e instanceof ApiError && e.status === 400) showErrors(e.fields);
      else toast(e.message, 'error');
    }
  }

  async function remove() {
    const ok = await confirmDialog({ title: 'Eliminar receta', message: `¿Eliminar "${recipe.name}"? Esta acción no se puede deshacer.`, confirmLabel: 'Eliminar', danger: true });
    if (!ok) return;
    try {
      await api.deleteRecipe(recipe.id);
      setDirty(false);
      toast('Receta eliminada');
      location.hash = '#/kitchen/recipes';
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  // ───── Montaje ─────
  const form = h('form', { novalidate: true, onSubmit: (e) => { e.preventDefault(); save(false); } },
    h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Datos del plato'), h('div', { class: 'form-grid', style: 'margin-top:14px' }, Object.values(f).map((x) => x.el))),
  );
  const ingredientsPanel = h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Ingredientes'), h('p', { class: 'panel-sub' }, 'Cantidad que lleva la receta completa. Puedes usar otra unidad compatible (p. ej. kg si el ingrediente se consume en g).'), linesHost, linesError, h('div', { style: 'margin-top:14px' }, addBtn));

  root.append(
    h('a', { href: '#/kitchen/recipes', class: 'muted', style: 'display:inline-block;margin-bottom:12px' }, '← Recetas'),
    h('div', { class: 'page-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Brandium Kitchen'), title, unsaved), h('div', { class: 'page-actions' }, !isNew ? h('button', { class: 'btn btn-danger', type: 'button', onClick: remove }, icon('trash', { size: 16, cls: '' }), 'Eliminar') : null, saveMain)),
    h('datalist', { id: 'rcat-list' }, CATEGORIES.map((c) => h('option', { value: c }))),
    h('div', { class: 'editor' }, h('div', { class: 'stack' }, form, ingredientsPanel), h('div', { class: 'stack sticky' }, results, sim)),
  );
  drawLines();
  refresh();
}
