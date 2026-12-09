// Datos del negocio y objetivos. Solo el propietario puede cambiarlos.
import { api, ApiError } from '../api.js';
import { h, clear } from '../dom.js';
import { applyErrors, decimalInput, field, norm, select, textInput } from '../forms.js';
import { can, refreshSettings } from '../session.js';
import { errorState, loadingState, toast } from '../ui.js';

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  api.settings().then(draw, (e) => clear(root).append(errorState(e, () => { clear(root).append(loadingState()); mount(clear(container)); })));

  function draw(s) {
    const editable = can('owner');
    const f = {
      businessName: field({ label: 'Nombre del negocio', control: textInput(s.businessName, { maxlength: '120' }) }),
      legalName: field({ label: 'Razón social', control: textInput(s.legalName, { maxlength: '160' }) }),
      taxId: field({ label: 'CIF/NIF', control: textInput(s.taxId, { maxlength: '40' }) }),
      phone: field({ label: 'Teléfono', control: textInput(s.phone, { maxlength: '30', inputmode: 'tel' }) }),
      email: field({ label: 'Correo del negocio', control: textInput(s.email, { type: 'email', maxlength: '160' }) }),
      address: field({ label: 'Dirección', span2: true, control: textInput(s.address, { maxlength: '240' }) }),
      defaultVatPct: field({ label: 'IVA por defecto', hint: 'Se propone al crear recetas, movimientos y compras. No cambia lo ya guardado.', addon: '%', control: select(['0', '4', '10', '21'].map((v) => ({ value: v, label: v })), s.defaultVatPct) }),
      defaultTargetFoodCostPct: field({ label: 'Food Cost objetivo por defecto', hint: 'Se propone en las recetas nuevas. Cada receta puede tener el suyo.', addon: '%', control: decimalInput(s.defaultTargetFoodCostPct) }),
      monthlyIncomeTarget: field({ label: 'Objetivo de ingresos mensuales', hint: 'Sin IVA. Opcional: si lo rellenas, Finanzas muestra cuánto llevas del objetivo.', addon: '€', control: decimalInput(s.monthlyIncomeTarget ?? '') }),
    };
    if (!editable) for (const x of Object.values(f)) x.control.disabled = true;
    const save = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Guardar cambios');
    const form = h('form', { novalidate: true, class: 'stack' },
      editable ? null : h('div', { class: 'notice' }, 'Solo el propietario puede cambiar estos datos.'),
      h('div', { class: 'form-grid card-pad' }, Object.values(f).map((x) => x.el)),
      editable ? h('div', null, save) : null);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      save.disabled = true;
      const body = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, norm(v.control.value)]));
      body.businessName = f.businessName.control.value.trim();
      for (const k of ['legalName', 'taxId', 'phone', 'email', 'address']) body[k] = f[k].control.value.trim();
      body.monthlyIncomeTarget = body.monthlyIncomeTarget === '' ? null : body.monthlyIncomeTarget;
      try {
        await api.saveSettings(body);
        applyErrors(f, {});
        await refreshSettings();
        toast('Ajustes guardados');
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (!applyErrors(f, err.fields)) toast(err.message, 'error');
      } finally {
        save.disabled = false;
      }
    });
    clear(root).append(form);
  }
}
