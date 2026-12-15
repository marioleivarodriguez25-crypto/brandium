// Datos del negocio, perfil del establecimiento y objetivos (S5).
// Pueden cambiarlos el propietario y los administradores (settings:write).
import { api, ApiError } from '../api.js';
import { h, clear } from '../dom.js';
import { applyErrors, decimalInput, field, norm, select, textInput } from '../forms.js';
import {
  COST_PREFERENCES, COUNTRIES, CURRENCIES, ESTABLISHMENT_TYPES, FISCAL_REGIMES,
  SERVICE_TYPES, TIMEZONES, withCurrent,
} from '../profileOptions.js';
import { canTenant, refreshSettings } from '../session.js';
import { errorState, loadingState, toast } from '../ui.js';

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  api.settings().then(draw, (e) => clear(root).append(errorState(e, () => { clear(root).append(loadingState()); mount(clear(container)); })));

  function draw(s) {
    const editable = canTenant('admin');
    const f = {
      businessName: field({ label: 'Nombre del negocio', control: textInput(s.businessName, { maxlength: '120' }) }),
      establishmentType: field({ label: 'Tipo de establecimiento', control: select(ESTABLISHMENT_TYPES, s.establishmentType ?? '') }),
      legalName: field({ label: 'Razón social', control: textInput(s.legalName, { maxlength: '160' }) }),
      taxId: field({ label: 'CIF/NIF', control: textInput(s.taxId, { maxlength: '40' }) }),
      phone: field({ label: 'Teléfono', control: textInput(s.phone, { maxlength: '30', inputmode: 'tel' }) }),
      email: field({ label: 'Correo del negocio', control: textInput(s.email, { type: 'email', maxlength: '160' }) }),
      address: field({ label: 'Dirección', span2: true, control: textInput(s.address, { maxlength: '240' }) }),
      country: field({ label: 'País', control: select(withCurrent(COUNTRIES, s.country), s.country || 'ES') }),
      currency: field({ label: 'Moneda', control: select(withCurrent(CURRENCIES, s.currency), s.currency || 'EUR') }),
      timezone: field({ label: 'Zona horaria', hint: 'Para fechas y cierres de mes correctos.', control: select(withCurrent(TIMEZONES, s.timezone), s.timezone || 'Europe/Madrid') }),
      employeesCount: field({ label: 'Número de empleados', hint: 'Aproximado; ayuda a interpretar los costes de personal.', control: textInput(s.employeesCount ?? '', { inputmode: 'numeric' }) }),
      locationsCount: field({ label: 'Número de establecimientos', hint: 'Informativo por ahora: Brandium trabaja con la empresa activa que elijas.', control: textInput(s.locationsCount ?? '1', { inputmode: 'numeric' }) }),
      serviceType: field({ label: 'Tipo de servicio principal', control: select(SERVICE_TYPES, s.serviceType ?? '') }),
      fiscalRegime: field({ label: 'Régimen fiscal', control: select(FISCAL_REGIMES, s.fiscalRegime ?? '') }),
      costPreferences: field({ label: 'Indicador prioritario', hint: 'Lo que quieres vigilar sobre todo; el resto sigue en Dashboard e Informes.', control: select(COST_PREFERENCES, s.costPreferences ?? '') }),
      defaultVatPct: field({ label: 'IVA por defecto', hint: 'Se propone al crear recetas, movimientos y compras. No cambia lo ya guardado.', addon: '%', control: select(['0', '4', '10', '21'].map((v) => ({ value: v, label: v })), s.defaultVatPct) }),
      defaultTargetFoodCostPct: field({ label: 'Food Cost objetivo por defecto', hint: 'Se propone en las recetas nuevas. Cada receta puede tener el suyo.', addon: '%', control: decimalInput(s.defaultTargetFoodCostPct) }),
      monthlyIncomeTarget: field({ label: 'Objetivo de ingresos mensuales', hint: 'Sin IVA. Opcional: si lo rellenas, Finanzas muestra cuánto llevas del objetivo.', addon: '€', control: decimalInput(s.monthlyIncomeTarget ?? '') }),
    };
    if (!editable) for (const x of Object.values(f)) x.control.disabled = true;
    const save = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Guardar cambios');
    const form = h('form', { novalidate: true, class: 'stack' },
      editable ? null : h('div', { class: 'notice' }, 'Solo el propietario o un administrador puede cambiar estos datos.'),
      h('div', { class: 'form-grid card-pad' }, Object.values(f).map((x) => x.el)),
      editable ? h('div', null, save) : null);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      save.disabled = true;
      const body = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, norm(v.control.value)]));
      for (const k of ['businessName', 'legalName', 'taxId', 'phone', 'email', 'address']) body[k] = f[k].control.value.trim();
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
