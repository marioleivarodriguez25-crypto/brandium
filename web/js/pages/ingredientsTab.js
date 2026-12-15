// Pestaña Ingredientes: listado, alta, edición y borrado.
import { api, ApiError } from '../api.js';
import { Decimal, UNITS, UNIT_CODES, areCompatible, compatibleUnits, costPerConsumptionUnit, usableQuantity } from '/shared/engine/index.js';
import { validateIngredientInput } from '/shared/validation.js';
import { h, clear, icon, money, moneyUnit, pct, qty, dateShort } from '../dom.js';
import { field, textInput, decimalInput, select, norm, applyErrors } from '../forms.js';
import { changeBadge, confirmDialog, demoBadge, demoBanner, emptyState, errorState, loadingState, openDialog, toast } from '../ui.js';

const CATEGORIES = ['Verdura', 'Fruta', 'Carne', 'Pescado', 'Huevos y lácteos', 'Aceites', 'Panadería', 'Despensa', 'Bebidas', 'Otros'];
const unitOptions = (codes) => codes.map((c) => ({ value: c, label: UNITS[c].label }));

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  let all = [];
  let query = '';
  let suppliers = [];

  async function load() {
    clear(root).append(loadingState());
    try {
      [all, suppliers] = await Promise.all([api.ingredients(), api.suppliers()]);
      draw();
      if (location.hash.includes('?new')) {
        history.replaceState(null, '', '#/kitchen/ingredients');
        openForm(null);
      }
    } catch (e) {
      clear(root).append(errorState(e, load));
    }
  }

  function draw() {
    clear(root);
    if (all.some((i) => i.isDemo)) root.append(demoBanner(load));
    if (all.length === 0) {
      root.append(
        emptyState({
          title: 'Aún no hay ingredientes',
          text: 'Un ingrediente es lo que compras: su precio, la cantidad y la merma. Con eso Brandium calcula cuánto te cuesta cada gramo, mililitro o unidad que usas en tus platos.',
          actions: [
            h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openForm(null) }, 'Crear mi primer ingrediente'),
            h('button', { class: 'btn', type: 'button', onClick: loadDemo }, 'Cargar datos de demostración'),
          ],
        }),
      );
      return;
    }
    const search = h('input', { class: 'input', type: 'search', placeholder: 'Buscar por nombre, categoría o proveedor', 'aria-label': 'Buscar ingredientes', value: query });
    const tableHost = h('div');
    search.addEventListener('input', () => {
      query = search.value;
      drawTable(tableHost);
    });
    root.append(h('div', { class: 'toolbar' }, search, h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openForm(null) }, icon('plus', { size: 16, cls: '' }), 'Nuevo ingrediente')), tableHost);
    drawTable(tableHost);
  }

  function drawTable(host) {
    clear(host);
    const q = query.trim().toLowerCase();
    const rows = all.filter((i) => !q || [i.name, i.category, i.supplier ?? ''].some((t) => t.toLowerCase().includes(q)));
    if (rows.length === 0) {
      host.append(h('div', { class: 'notice' }, `Ningún ingrediente coincide con "${query}".`));
      return;
    }
    host.append(
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          null,
          h('thead', null, h('tr', null, ['Ingrediente', 'Compra', 'Merma', 'Coste por unidad de consumo', 'Precio actualizado', ''].map((t, idx) => h('th', { class: idx === 2 || idx === 3 ? 'r' : '' }, t)))),
          h(
            'tbody',
            null,
            rows.map((i) =>
              h(
                'tr',
                null,
                h('td', null, h('span', { class: 'name-cell' }, i.name, ' ', i.isDemo ? demoBadge() : null), h('span', { class: 'sub' }, [i.category, i.supplier].filter(Boolean).join(' · '))),
                h('td', { class: 'num' }, `${money(i.purchasePrice)} / ${qty(i.purchaseQuantity)} ${UNITS[i.purchaseUnit].symbol}`),
                h('td', { class: 'r num' }, pct(i.wastePct)),
                h('td', { class: 'r num' }, h('strong', null, moneyUnit(i.costPerUnit)), ` / ${UNITS[i.consumptionUnit].symbol}`, i.lastChangePct !== null ? h('span', { class: 'sub' }, changeBadge(i.lastChangePct)) : null),
                h('td', { class: 'num muted' }, dateShort(i.priceUpdatedAt)),
                h('td', null, h('div', { class: 'row-actions' }, h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Editar ${i.name}`, onClick: () => openForm(i) }, icon('edit', { size: 16, cls: '' })), h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Eliminar ${i.name}`, onClick: () => remove(i) }, icon('trash', { size: 16, cls: '' })))),
              ),
            ),
          ),
        ),
      ),
    );
  }

  async function loadDemo(e) {
    e.currentTarget.disabled = true;
    try {
      const r = await api.loadDemo();
      toast(`Cargados ${r.ingredients} ingredientes y ${r.recipes} recetas de demostración`);
      load();
    } catch (err) {
      toast(err.message, 'error');
      e.currentTarget.disabled = false;
    }
  }

  async function remove(i) {
    const ok = await confirmDialog({ title: 'Eliminar ingrediente', message: `¿Eliminar "${i.name}"? Esta acción no se puede deshacer.`, confirmLabel: 'Eliminar', danger: true });
    if (!ok) return;
    try {
      await api.deleteIngredient(i.id);
      toast('Ingrediente eliminado');
      load();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        await confirmDialog({ title: 'No se puede eliminar', message: [`"${i.name}" se usa en: ${e.recipes.join(', ')}.`, 'Quítalo de esas recetas y vuelve a intentarlo.'], confirmLabel: 'Entendido' });
      } else toast(e.message, 'error');
    }
  }

  async function loadHistory(ingredient, host) {
    const title = host.firstChild;
    const body = h('div');
    host.replaceChildren(title, body);
    try {
      const points = await api.priceHistory(ingredient.id);
      const sym = UNITS[ingredient.consumptionUnit].symbol;
      if (points.length < 2) {
        body.append(h('p', { class: 'explain' }, 'Todavía no hay cambios de precio. Cuando modifiques el precio, la cantidad o la unidad de compra, quedará registrado aquí con su variación.'));
      }
      body.append(
        h('div', { class: 'table-wrap', style: 'margin-top:10px' }, h('table', null,
          h('thead', null, h('tr', null, h('th', null, 'Fecha'), h('th', null, 'Compra'), h('th', { class: 'r' }, `Coste / ${sym}`), h('th', { class: 'r' }, 'Variación'))),
          h('tbody', null, [...points].reverse().map((p) => h('tr', null,
            h('td', { class: 'num' }, dateShort(p.recordedAt)),
            h('td', { class: 'num' }, `${money(p.purchasePrice)} / ${qty(p.purchaseQuantity)} ${UNITS[p.purchaseUnit].symbol}`),
            h('td', { class: 'r num' }, moneyUnit(p.costPerUnit)),
            h('td', { class: 'r' }, p.changePct === null ? h('span', { class: 'muted' }, 'Primer registro') : changeBadge(p.changePct)),
          ))),
        )),
        points.length >= 2 ? h('p', { class: 'explain', style: 'margin-top:8px' }, 'La variación compara el coste por unidad de consumo, así un cambio de formato (p. ej. de 5 kg a 10 kg) no cuenta como subida.') : null,
      );
    } catch (e) {
      body.append(h('div', { class: 'notice bad' }, `No se pudo cargar el histórico: ${e.message}`));
    }
  }

  function openForm(existing) {
    const v = existing ?? { name: '', category: '', supplier: '', purchasePrice: '', purchaseQuantity: '', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0' };
    const f = {
      name: field({ label: 'Nombre', control: textInput(v.name, { maxlength: 120, placeholder: 'Ej.: Tomate pera' }), span2: true }),
      category: field({ label: 'Categoría', control: textInput(v.category, { list: 'cat-list', maxlength: 60, placeholder: 'Ej.: Verdura' }) }),
      supplier: field({ label: 'Proveedor habitual (opcional)', hint: suppliers.length ? 'Gestiona tus proveedores en Compras y proveedores.' : 'Aún no hay proveedores: créalos en Compras y proveedores.', control: select([{ value: '', label: 'Sin proveedor' }, ...suppliers.filter((s) => s.active || s.id === v.supplierId).map((s) => ({ value: s.id, label: s.active ? s.name : `${s.name} (inactivo)` }))], v.supplierId ?? '') }),
      purchasePrice: field({ label: 'Precio de compra', hint: 'Lo que pagas por la cantidad indicada, sin IVA', control: decimalInput(v.purchasePrice, { placeholder: '0,00' }), addon: '€' }),
      purchaseQuantity: field({ label: 'Cantidad comprada', control: decimalInput(v.purchaseQuantity, { placeholder: 'Ej.: 5' }) }),
      purchaseUnit: field({ label: 'Unidad de compra', control: select(unitOptions(UNIT_CODES), v.purchaseUnit) }),
      consumptionUnit: field({ label: 'Unidad de consumo', hint: 'La unidad en la que usas el ingrediente en las recetas', control: select(unitOptions(compatibleUnits(v.purchaseUnit)), v.consumptionUnit) }),
      wastePct: field({ label: 'Merma estimada', hint: 'Parte que se pierde al limpiar o cocinar (piel, huesos…)', control: decimalInput(v.wastePct, { placeholder: '0' }), addon: '%' }),
    };
    const preview = h('div', { class: 'preview', 'aria-live': 'polite' });
    const datalist = h('datalist', { id: 'cat-list' }, CATEGORIES.map((c) => h('option', { value: c })));

    const read = () => ({
      name: f.name.control.value,
      category: f.category.control.value,
      // Si el ingrediente tenía un proveedor escrito a mano sin enlazar, se conserva el texto (no se pierde información).
      supplier: f.supplier.control.value ? '' : (existing?.supplier ?? ''),
      supplierId: f.supplier.control.value || null,
      purchasePrice: norm(f.purchasePrice.control.value),
      purchaseQuantity: norm(f.purchaseQuantity.control.value),
      purchaseUnit: f.purchaseUnit.control.value,
      consumptionUnit: f.consumptionUnit.control.value,
      wastePct: norm(f.wastePct.control.value || '0'),
    });

    function updatePreview() {
      clear(preview);
      const r = read();
      const check = validateIngredientInput(r);
      const price = Decimal.tryParse(r.purchasePrice);
      const q = Decimal.tryParse(r.purchaseQuantity);
      const w = Decimal.tryParse(r.wastePct);
      if (!price || !q || !w || q.lte(0) || w.isNegative() || w.gte(100)) {
        preview.append(h('span', { class: 'muted' }, 'Rellena precio, cantidad y merma para ver el coste real por unidad.'));
        return;
      }
      void check;
      // Entre el evento "input" y el "change" de la unidad de compra hay un instante con unidades incompatibles.
      if (!areCompatible(r.purchaseUnit, r.consumptionUnit)) return;
      const input = { purchasePrice: price, purchaseQuantity: q, purchaseUnit: r.purchaseUnit, consumptionUnit: r.consumptionUnit, wastePct: w };
      const cost = costPerConsumptionUnit(input);
      const sym = UNITS[r.consumptionUnit].symbol;
      preview.append(
        h('div', { class: 'metric-list' },
          h('div', { class: 'metric' }, h('div', { class: 'metric-name' }, 'Cantidad útil real', h('small', null, 'Cantidad comprada menos la merma')), h('div', { class: 'metric-value num' }, `${qty(usableQuantity(input).toString())} ${sym}`)),
          h('div', { class: 'metric' }, h('div', { class: 'metric-name' }, 'Coste por unidad de consumo', h('small', null, 'Precio de compra ÷ cantidad útil real')), h('div', { class: 'metric-value num big good' }, `${moneyUnit(cost.toString())} / ${sym}`)),
        ),
      );
    }

    // La unidad de consumo solo ofrece unidades del mismo tipo que la de compra.
    f.purchaseUnit.control.addEventListener('change', () => {
      const compat = compatibleUnits(f.purchaseUnit.control.value);
      const cons = f.consumptionUnit.control;
      const keep = compat.includes(cons.value) ? cons.value : compat.includes('g') ? 'g' : compat.includes('ml') ? 'ml' : 'ud';
      clear(cons).append(...unitOptions(compat).map((o) => h('option', { value: o.value }, o.label)));
      cons.value = keep;
      updatePreview();
    });

    const historyHost = existing ? h('div', { class: 'history' }, h('div', { class: 'panel-title', style: 'margin-top:22px' }, 'Histórico de precios'), h('div', { class: 'muted', style: 'font-size:13px' }, 'Cargando…')) : null;
    const form = h('form', { novalidate: true },
      h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el)),
      datalist,
      preview,
      historyHost,
    );
    if (existing) loadHistory(existing, historyHost);
    form.addEventListener('input', updatePreview);
    updatePreview();

    const saveBtn = h('button', { class: 'btn btn-primary', type: 'submit', form: 'ing-form' }, existing ? 'Guardar cambios' : 'Crear ingrediente');
    form.id = 'ing-form';
    const { close } = openDialog({ title: existing ? 'Editar ingrediente' : 'Nuevo ingrediente', body: form, footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), saveBtn] });
    f.name.control.focus();

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = read();
      const local = validateIngredientInput(data);
      if (!local.ok) {
        applyErrors(f, local.errors);
        form.querySelector('.invalid')?.focus();
        return;
      }
      saveBtn.disabled = true;
      try {
        if (existing) await api.updateIngredient(existing.id, data);
        else await api.createIngredient(data);
        close();
        toast(existing ? 'Ingrediente actualizado' : 'Ingrediente creado');
        load();
      } catch (err) {
        saveBtn.disabled = false;
        if (err instanceof ApiError && err.status === 400) {
          applyErrors(f, err.fields);
          form.querySelector('.invalid')?.focus();
        } else if (err instanceof ApiError && err.status === 409) {
          f.consumptionUnit.setError(`${err.message}: ${err.recipes.join(', ')}`);
        } else toast(err.message, 'error');
      }
    });
  }

  load();
}
