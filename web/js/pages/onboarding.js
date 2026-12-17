// Configuración inicial (S5): 6 pasos pausables y reanudables. El avance se
// guarda en el servidor al avanzar, pausar o saltar; ningún campo es
// obligatorio salvo el nombre si se rellena (validación del servidor).
import { api, ApiError } from '../api.js';
import { h, clear, icon, money, pct } from '../dom.js';
import { applyErrors, decimalInput, field, norm, select, textInput } from '../forms.js';
import {
  COST_PREFERENCES, COUNTRIES, CURRENCIES, ESTABLISHMENT_TYPES, FISCAL_REGIMES,
  SERVICE_TYPES, TIMEZONES, labelOf, withCurrent,
} from '../profileOptions.js';
import { canTenant, refreshSettings, session } from '../session.js';
import { confirmDialog, errorState, kpi, loadingState, toast } from '../ui.js';

const STEPS = ['Bienvenida', 'Establecimiento', 'Negocio', 'Finanzas', 'Kitchen', 'Finalizar'];
const dec = (v) => (v === null || v === undefined || v === '' ? '' : String(v).replace('.', ','));

export function mount(container) {
  container.append(
    h('div', { class: 'page-head' },
      h('div', null,
        h('div', { class: 'eyebrow' }, 'Primeros pasos'),
        h('h1', { class: 'page-title' }, 'Configura tu negocio'),
        h('p', { class: 'page-sub' }, 'Seis pasos cortos para que Brandium hable el idioma de tu establecimiento. Puedes pausar y seguir cuando quieras: el avance queda guardado.'))),
  );
  const root = h('div', { class: 'stack' }, loadingState(3));
  container.append(root);

  let state = null; // estado del servidor
  let step = 1; // paso en pantalla
  let draft = {}; // ajustes tecleados (aún sin guardar) + los del servidor
  let fields = {}; // campos del paso actual, para errores del servidor
  let busy = false;

  async function load() {
    clear(root).append(loadingState(3));
    try {
      state = await api.onboarding();
      draft = { ...state.settings };
      step = Math.min(6, Math.max(1, state.step || 1));
      draw();
    } catch (e) {
      clear(root).append(errorState(e, load));
    }
  }

  function stepper() {
    const done = new Set(state.completedSteps ?? []);
    const progress = Math.round((done.size / STEPS.length) * 100);
    const bar = h('div', { class: 'progress-fill' });
    bar.style.width = `${progress}%`;
    return h('div', { class: 'onboarding-head no-print' },
      h('ol', { class: 'stepper', 'aria-label': 'Progreso de la configuración' },
        STEPS.map((label, i) => {
          const n = i + 1;
          const isDone = done.has(n) && n !== step;
          const dot = h('span', { class: 'step-dot', 'aria-hidden': 'true' }, isDone ? icon('check', { size: 14, cls: '' }) : String(n));
          const content = [dot, h('span', { class: 'step-label' }, label)];
          return h('li', { class: `step${n === step ? ' current' : ''}${isDone ? ' done' : ''}`, 'aria-current': n === step ? 'step' : null },
            n < step
              ? h('button', { class: 'step-btn', type: 'button', onClick: () => goTo(n) }, content)
              : h('span', { class: 'step-btn step-static' }, content));
        })),
      h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(progress), 'aria-label': `Configuración completada al ${progress} %` }, bar),
      h('p', { class: 'muted small' }, `Paso ${step} de ${STEPS.length} · ${STEPS[step - 1]}`));
  }

  function goTo(n) {
    collect();
    step = n;
    draw();
  }

  /** Lee los campos del paso en pantalla hacia el borrador. */
  function collect() {
    for (const [key, f] of Object.entries(fields)) {
      const raw = f.control.value;
      if (key === 'defaultTargetFoodCostPct') draft[key] = norm(raw);
      else if (key === 'monthlyIncomeTarget') draft[key] = norm(raw) === '' ? null : norm(raw);
      else draft[key] = typeof raw === 'string' ? raw.trim() : raw;
    }
  }

  /** Ajustes a enviar: solo si algo cambió respecto al servidor (evita guardados vacíos). */
  function settingsPayload() {
    const keys = Object.keys(fields);
    if (!keys.length) return undefined;
    const changed = keys.some((k) => String(draft[k] ?? '') !== String(state.settings[k] ?? ''));
    if (!changed) return undefined;
    return Object.fromEntries(keys.map((k) => [k, draft[k]]));
  }

  async function save(action) {
    if (busy) return null;
    collect();
    busy = true;
    draw();
    try {
      const settings = settingsPayload();
      const res = await api.saveOnboarding({ step, action, ...(settings ? { settings } : {}) });
      state = res;
      draft = { ...res.settings, ...Object.fromEntries(Object.entries(draft).filter(([k]) => !(k in (settings ?? {})))) };
      if (settings) await refreshSettings();
      return res;
    } catch (err) {
      busy = false;
      draw();
      if (err instanceof ApiError && err.status === 400 && Object.keys(err.fields).length) {
        const matched = applyErrors(fields, err.fields);
        const orphan = Object.entries(err.fields).find(([k]) => !(k in fields));
        if (!matched || orphan) toast(orphan ? orphan[1] : err.message, 'error');
        root.querySelector('.invalid')?.focus();
      } else {
        toast(err instanceof ApiError ? err.message : 'No se pudo guardar el avance', 'error');
      }
      return null;
    } finally {
      busy = false;
    }
  }

  async function next() {
    const res = await save(step === 6 ? 'complete' : 'next');
    if (!res) return;
    if (res.status === 'completed') {
      toast('Configuración completada. Bienvenido a Brandium.');
      location.hash = '#/';
      return;
    }
    step = Math.min(6, Math.max(1, res.step || step + 1));
    draw();
  }

  async function pause() {
    const res = await save('pause');
    if (!res) return;
    toast('Avance guardado. Puedes continuar la configuración cuando quieras.');
    location.hash = '#/';
  }

  async function skip() {
    const ok = await confirmDialog({
      title: 'Saltar la configuración',
      message: [
        'Podrás usar Brandium igualmente y completar estos datos más adelante en Configuración.',
        'Si cambias de opinión, la guía sigue disponible desde Mi cuenta.',
      ],
      confirmLabel: 'Saltar configuración',
    });
    if (!ok) return;
    const res = await save('skip');
    if (!res) return;
    location.hash = '#/';
  }

  /** Guarda la pausa antes de salir a crear datos (paso Kitchen). */
  async function saveAndGo(href) {
    await save('pause');
    location.hash = href;
  }

  function footer() {
    return h('div', { class: 'onboarding-foot no-print' },
      h('div', { class: 'onboarding-foot-left' },
        h('button', { class: 'btn btn-ghost', type: 'button', disabled: busy, onClick: skip }, 'Saltar configuración'),
        h('button', { class: 'btn', type: 'button', disabled: busy, onClick: pause }, 'Pausar y salir')),
      h('div', { class: 'onboarding-foot-right' },
        step > 1 ? h('button', { class: 'btn', type: 'button', disabled: busy, onClick: () => goTo(step - 1) }, 'Anterior') : null,
        h('button', { class: 'btn btn-primary', type: 'button', disabled: busy, 'data-ro': '1', onClick: next },
          busy ? 'Guardando…' : step === 6 ? 'Terminar e ir al Dashboard' : step === 1 ? 'Empezar' : 'Siguiente')));
  }

  function factsKpis() {
    const f = state.facts ?? { ingredientCount: 0, recipeCount: 0, pricedRecipeCount: 0 };
    return h('div', { class: 'grid grid-kpi grid-kpi-3' },
      kpi({ label: 'Ingredientes', value: String(f.ingredientCount), note: f.ingredientCount ? 'En tu catálogo' : 'Aún no has creado ninguno' }),
      kpi({ label: 'Recetas', value: String(f.recipeCount), note: f.recipeCount ? 'Platos con escandallo' : 'Aún no has creado ninguna' }),
      kpi({ label: 'Recetas con precio', value: String(f.pricedRecipeCount), note: f.recipeCount && f.pricedRecipeCount < f.recipeCount ? 'Faltan precios de venta para el Food Cost' : 'Con precio de venta para calcular el Food Cost' }));
  }

  function recommendations() {
    const f = state.facts ?? { ingredientCount: 0, recipeCount: 0, pricedRecipeCount: 0 };
    const out = [];
    if (!draft.businessName) out.push('Pon nombre a tu establecimiento en Configuración → Negocio y objetivos para personalizar informes y pantallas.');
    if (f.ingredientCount === 0) out.push('Crea tu primer ingrediente con su precio de compra: es la base de todos los costes.');
    else if (f.recipeCount === 0) out.push('Ya tienes ingredientes: crea tu primera receta para ver coste por ración y Food Cost.');
    else if (f.pricedRecipeCount < f.recipeCount) out.push('Añade precio de venta a las recetas que no lo tienen: sin precio no hay Food Cost ni margen.');
    out.push('Registra ingresos y gastos en Finanzas y recibe tus compras: el Dashboard calculará resultado y Food Cost del mes con datos reales.');
    out.push('Invita a tu equipo desde Configuración → Empresa y miembros con el rol que corresponda a cada persona.');
    return out;
  }

  function stepBody() {
    fields = {};
    const s = draft;
    if (step === 1) {
      const userName = session.user?.name;
      const company = session.tenant?.name || s.businessName;
      return h('div', { class: 'stack' },
        h('h2', { class: 'onboarding-title' }, userName ? `Hola, ${userName}` : 'Bienvenido a Brandium'),
        h('p', { class: 'muted' },
          company ? `Vamos a dejar lista la empresa «${company}» en unos minutos. ` : 'Vamos a dejar listo tu negocio en unos minutos. ',
          'Brandium calcula el coste real de tus platos, controla inventario y compras, y te dice si el mes gana o pierde dinero.'),
        h('ul', { class: 'onboarding-list' },
          h('li', null, h('strong', null, 'Sin campos obligatorios. '), 'Puedes avanzar dejando cosas en blanco y completarlas luego en Configuración.'),
          h('li', null, h('strong', null, 'Pausable. '), '«Pausar y salir» guarda tu avance y retomas en este mismo paso.'),
          h('li', null, h('strong', null, 'Datos reales. '), 'Nada se inventa: cada cifra saldrá de tus ingredientes, recetas, compras y apuntes.')));
    }
    if (step === 2) {
      fields = {
        businessName: field({ label: 'Nombre del establecimiento', hint: 'Como lo conocen tus clientes. Si lo rellenas, no puede quedar vacío al guardar.', control: textInput(s.businessName ?? '', { maxlength: '120', placeholder: 'p. ej. Bar La Plaza' }) }),
        establishmentType: field({ label: 'Tipo de establecimiento', control: select(ESTABLISHMENT_TYPES, s.establishmentType ?? '') }),
        address: field({ label: 'Dirección', span2: true, control: textInput(s.address ?? '', { maxlength: '240' }) }),
        country: field({ label: 'País', control: select(withCurrent(COUNTRIES, s.country), s.country || 'ES') }),
        currency: field({ label: 'Moneda', control: select(withCurrent(CURRENCIES, s.currency), s.currency || 'EUR') }),
        timezone: field({ label: 'Zona horaria', hint: 'Para fechas y cierres de mes correctos.', control: select(withCurrent(TIMEZONES, s.timezone), s.timezone || 'Europe/Madrid') }),
      };
      return h('div', { class: 'stack' },
        h('h2', { class: 'onboarding-title' }, 'Tu establecimiento'),
        h('p', { class: 'muted' }, 'Lo básico para identificar el negocio. Todo se puede cambiar después en Configuración.'),
        h('div', { class: 'form-grid' }, Object.values(fields).map((f) => f.el)));
    }
    if (step === 3) {
      fields = {
        employeesCount: field({ label: 'Número de empleados', hint: 'Aproximado; ayuda a interpretar tus costes de personal.', control: textInput(s.employeesCount ?? '', { inputmode: 'numeric', placeholder: 'p. ej. 6' }) }),
        locationsCount: field({ label: 'Número de establecimientos', hint: 'Informativo por ahora: Brandium trabaja con la empresa activa que elijas.', control: textInput(s.locationsCount ?? '1', { inputmode: 'numeric' }) }),
        serviceType: field({ label: 'Tipo de servicio principal', control: select(SERVICE_TYPES, s.serviceType ?? '') }),
        costPreferences: field({ label: '¿Qué quieres vigilar sobre todo?', hint: 'Tu indicador prioritario; el resto seguirá disponible en Dashboard e Informes.', control: select(COST_PREFERENCES, s.costPreferences ?? '') }),
      };
      return h('div', { class: 'stack' },
        h('h2', { class: 'onboarding-title' }, 'Cómo funciona tu negocio'),
        h('p', { class: 'muted' }, 'Con esto adaptamos recomendaciones y explicaciones a tu forma de trabajar.'),
        h('div', { class: 'form-grid' }, Object.values(fields).map((f) => f.el)));
    }
    if (step === 4) {
      fields = {
        fiscalRegime: field({ label: 'Régimen fiscal', hint: 'Si no lo sabes, déjalo sin indicar y pregúntale a tu asesoría.', control: select(FISCAL_REGIMES, s.fiscalRegime ?? '') }),
        defaultVatPct: field({ label: 'IVA por defecto', hint: 'Se propone al crear recetas, compras y apuntes. No cambia lo ya guardado.', addon: '%', control: select(['0', '4', '10', '21'].map((v) => ({ value: v, label: v })), s.defaultVatPct || '10') }),
        defaultTargetFoodCostPct: field({ label: 'Food Cost objetivo por defecto', hint: 'Qué parte del precio sin IVA quieres que cuesten los ingredientes. En hostelería suele moverse entre el 25 % y el 35 %.', addon: '%', control: decimalInput(dec(s.defaultTargetFoodCostPct || '30')) }),
        currency: field({ label: 'Moneda de trabajo', control: select(withCurrent(CURRENCIES, s.currency), s.currency || 'EUR') }),
        monthlyIncomeTarget: field({ label: 'Objetivo de ingresos mensuales (opcional)', hint: 'Sin IVA. Si lo rellenas, Finanzas y el Dashboard muestran cuánto llevas del objetivo.', addon: '€', control: decimalInput(dec(s.monthlyIncomeTarget)) }),
      };
      return h('div', { class: 'stack' },
        h('h2', { class: 'onboarding-title' }, 'Tus números de partida'),
        h('p', { class: 'muted' }, 'Brandium trabaja siempre sin IVA: el impuesto no es ingreso ni coste tuyo, solo lo recaudas. Estos valores son propuestas editables, no te atan.'),
        h('div', { class: 'form-grid' }, Object.values(fields).map((f) => f.el)));
    }
    if (step === 5) {
      const f = state.facts ?? { ingredientCount: 0, recipeCount: 0, pricedRecipeCount: 0 };
      return h('div', { class: 'stack' },
        h('h2', { class: 'onboarding-title' }, 'Kitchen: el coste real de cada plato'),
        h('p', { class: 'muted' },
          'El ', h('strong', null, 'Food Cost'), ' es lo que cuestan los ingredientes de un plato dividido entre su precio de venta sin IVA. ',
          'Ejemplo: si un plato cuesta 3,00 € en ingredientes y se vende a 10,00 € sin IVA, su Food Cost es del 30 %. ',
          'Brandium lo calcula desde tus precios de compra reales y te avisa cuando un plato supera tu objetivo.'),
        factsKpis(),
        f.ingredientCount === 0
          ? h('div', { class: 'notice' }, 'Empieza creando un ingrediente con lo que pagas por él (por kg, litro o unidad). Después combínalos en recetas.')
          : f.recipeCount === 0
            ? h('div', { class: 'notice' }, 'Ya tienes ingredientes. Crea tu primera receta para ver coste por ración, Food Cost y precio recomendado.')
            : h('div', { class: 'notice' }, 'Ya tienes datos de cocina. Sigue añadiendo recetas y precios de venta para afinar el control.'),
        h('div', { class: 'quick-actions no-print' },
          h('button', { class: 'btn btn-primary', type: 'button', disabled: busy, onClick: () => saveAndGo('#/kitchen/ingredients?new') }, 'Crear ingrediente'),
          h('button', { class: 'btn', type: 'button', disabled: busy, onClick: () => saveAndGo('#/kitchen/recipes/new') }, 'Crear receta'),
          h('button', { class: 'btn', type: 'button', disabled: busy, onClick: () => saveAndGo('#/import') }, 'Importar desde Excel/CSV'),
          h('span', { class: 'muted small' }, 'Guardamos tu avance antes de salir; volverás a este paso al retomar la configuración.')));
    }
    // Paso 6: resumen y recomendaciones
    const row = (label, value) => h('div', { class: 'summary-row' }, h('dt', null, label), h('dd', null, value || 'Sin indicar'));
    return h('div', { class: 'stack' },
      h('h2', { class: 'onboarding-title' }, 'Todo listo para empezar'),
      h('p', { class: 'muted' }, 'Este es el perfil que queda guardado. Puedes cambiar cualquier dato en Configuración → Negocio y objetivos.'),
      h('dl', { class: 'summary-grid' },
        row('Establecimiento', s.businessName),
        row('Tipo', labelOf(ESTABLISHMENT_TYPES, s.establishmentType)),
        row('Dirección', s.address),
        row('País · moneda · zona horaria', [s.country, s.currency, s.timezone].filter(Boolean).join(' · ')),
        row('Empleados', s.employeesCount),
        row('Establecimientos', s.locationsCount),
        row('Servicio principal', labelOf(SERVICE_TYPES, s.serviceType)),
        row('Régimen fiscal', labelOf(FISCAL_REGIMES, s.fiscalRegime)),
        row('IVA por defecto', s.defaultVatPct ? pct(s.defaultVatPct) : ''),
        row('Food Cost objetivo', s.defaultTargetFoodCostPct ? pct(s.defaultTargetFoodCostPct) : ''),
        row('Objetivo de ingresos', s.monthlyIncomeTarget ? `${money(s.monthlyIncomeTarget)} / mes sin IVA` : ''),
        row('Indicador prioritario', labelOf(COST_PREFERENCES, s.costPreferences))),
      factsKpis(),
      h('div', null,
        h('h3', { class: 'section-title' }, 'Siguientes pasos recomendados'),
        h('ul', { class: 'onboarding-list' }, recommendations().map((r) => h('li', null, r)))));
  }

  function draw() {
    clear(root);
    if (!canTenant('admin')) {
      root.append(h('div', { class: 'panel stack' },
        h('h2', { class: 'onboarding-title' }, 'Configuración inicial'),
        h('p', { class: 'muted' }, 'Solo el propietario o un administrador de la empresa puede completar la configuración inicial. Pídeselo a quien te invitó; mientras tanto puedes trabajar con normalidad.'),
        h('div', { class: 'quick-actions' },
          h('a', { class: 'btn btn-primary', href: '#/', 'data-ro': '1' }, 'Ir al Dashboard'),
          h('a', { class: 'btn', href: '#/help' }, 'Ver la ayuda'))));
      return;
    }
    if (state.status === 'completed' || state.status === 'skipped') {
      root.append(h('div', { class: 'panel stack' },
        h('h2', { class: 'onboarding-title' }, state.status === 'completed' ? 'Configuración completada' : 'Configuración saltada'),
        h('p', { class: 'muted' }, state.status === 'completed'
          ? 'Ya completaste la configuración inicial. Si quieres repasarla, puedes empezar de nuevo: no se borra ningún dato.'
          : 'Saltaste la configuración inicial. Puedes hacerla ahora cuando quieras; no se borra ningún dato.'),
        factsKpis(),
        h('div', { class: 'quick-actions no-print' },
          h('button', { class: 'btn btn-primary', type: 'button', disabled: busy, onClick: restart }, state.status === 'completed' ? 'Repasar la configuración' : 'Hacer la configuración ahora'),
          h('a', { class: 'btn', href: '#/' }, 'Ir al Dashboard'))));
      return;
    }
    root.append(h('section', { class: 'panel onboarding-panel' }, stepper(), stepBody(), footer()));
  }

  async function restart() {
    if (busy) return;
    busy = true;
    try {
      state = await api.saveOnboarding({ step: 1, action: 'restart' });
      draft = { ...state.settings };
      step = 1;
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'No se pudo reiniciar la configuración', 'error');
    } finally {
      busy = false;
      draw();
    }
  }

  load();
}
