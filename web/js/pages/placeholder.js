// Módulos que aún no existen. Sin botones ni datos falsos: solo explican qué incluirán.
import { h } from '../dom.js';

const MODULES = {
  finance: {
    title: 'Finanzas',
    lead: 'Registro de ingresos y gastos, flujo de caja y comparaciones en el tiempo.',
    items: ['Registro de ingresos y gastos', 'Categorías y métodos de pago', 'Movimientos con filtros', 'Flujo de caja', 'Pagos y cobros pendientes', 'Comparaciones entre periodos'],
  },
  inventory: {
    title: 'Inventario',
    lead: 'Existencias, mermas y alertas de stock mínimo, conectadas con tus ingredientes.',
    items: ['Existencias por ingrediente', 'Stock mínimo y alertas', 'Entradas, salidas y ajustes', 'Mermas', 'Valor estimado del stock', 'Histórico de movimientos'],
  },
  purchases: {
    title: 'Compras y proveedores',
    lead: 'Proveedores, pedidos y facturas, con seguimiento de cómo cambian tus precios.',
    items: ['Proveedores y productos', 'Pedidos, albaranes y facturas', 'Histórico de precios', 'Comparación de precios entre proveedores', 'Actualización automática de costes de recetas'],
  },
  reports: {
    title: 'Informes',
    lead: 'Informes financieros y de rentabilidad listos para exportar.',
    items: ['Ingresos, gastos y beneficio estimado', 'Food Cost y rentabilidad', 'Compras e inventario', 'Evolución y comparaciones', 'Exportación'],
  },
  ai: {
    title: 'Brandium AI',
    lead: 'Un asistente que responderá con los datos reales de tu negocio, distinguiendo datos reales, estimaciones y datos que faltan.',
    items: ['Explicar resultados', 'Detectar anomalías', 'Simular escenarios', 'Analizar platos, gastos y proveedores', 'Recomendar acciones'],
  },
  settings: {
    title: 'Configuración',
    lead: 'Datos del establecimiento, usuarios, objetivos y preferencias fiscales.',
    items: ['Datos del establecimiento y perfil', 'Usuarios y permisos', 'Categorías', 'Configuración financiera y fiscal', 'Objetivos', 'Notificaciones y seguridad', 'Suscripción'],
  },
};

export function placeholderPage(container, id) {
  const m = MODULES[id];
  container.append(
    h('div', { class: 'page-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'En desarrollo'), h('h1', { class: 'page-title' }, m.title), h('p', { class: 'page-sub' }, m.lead))),
    h(
      'div',
      { class: 'panel' },
      h('div', { class: 'panel-title' }, 'Este módulo todavía no está disponible'),
      h('p', { class: 'panel-sub' }, 'La primera versión de Brandium se centra en Brandium Kitchen. Esto es lo que incluirá este módulo:'),
      h('ul', { class: 'soon-list' }, m.items.map((i) => h('li', null, i))),
      h('div', { class: 'divider' }),
      h('a', { href: '#/kitchen/recipes' }, 'Ir a Brandium Kitchen →'),
    ),
  );
}
