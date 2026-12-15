// Opciones del perfil del establecimiento (S5), compartidas por el onboarding
// y Configuración → Negocio. Los valores son los que valida el servidor.
export const ESTABLISHMENT_TYPES = [
  { value: '', label: 'Sin indicar' },
  { value: 'restaurante', label: 'Restaurante' },
  { value: 'bar', label: 'Bar' },
  { value: 'cafeteria', label: 'Cafetería' },
  { value: 'bar-restaurante', label: 'Bar-restaurante' },
  { value: 'cocina-central', label: 'Cocina central' },
  { value: 'otro', label: 'Otro' },
];

export const SERVICE_TYPES = [
  { value: '', label: 'Sin indicar' },
  { value: 'mesa', label: 'Servicio en mesa' },
  { value: 'barra', label: 'Barra' },
  { value: 'delivery', label: 'A domicilio' },
  { value: 'takeaway', label: 'Para llevar' },
  { value: 'mixto', label: 'Mixto' },
];

export const FISCAL_REGIMES = [
  { value: '', label: 'Sin indicar' },
  { value: 'general', label: 'Régimen general' },
  { value: 'simplificado', label: 'Régimen simplificado (módulos)' },
  { value: 'recargo-equivalencia', label: 'Recargo de equivalencia' },
  { value: 'otro', label: 'Otro' },
];

export const COST_PREFERENCES = [
  { value: '', label: 'Sin indicar' },
  { value: 'food-cost', label: 'Food Cost de cada plato' },
  { value: 'prime-cost', label: 'Prime cost (materia prima + personal)' },
  { value: 'margen', label: 'Margen bruto' },
  { value: 'resultado', label: 'Resultado del mes' },
];

export const COUNTRIES = [
  { value: 'ES', label: 'España (ES)' },
  { value: 'PT', label: 'Portugal (PT)' },
  { value: 'FR', label: 'Francia (FR)' },
  { value: 'IT', label: 'Italia (IT)' },
  { value: 'DE', label: 'Alemania (DE)' },
  { value: 'GB', label: 'Reino Unido (GB)' },
  { value: 'MX', label: 'México (MX)' },
  { value: 'AR', label: 'Argentina (AR)' },
  { value: 'CO', label: 'Colombia (CO)' },
  { value: 'CL', label: 'Chile (CL)' },
  { value: 'PE', label: 'Perú (PE)' },
  { value: 'US', label: 'Estados Unidos (US)' },
];

export const CURRENCIES = [
  { value: 'EUR', label: 'Euro (EUR)' },
  { value: 'GBP', label: 'Libra esterlina (GBP)' },
  { value: 'USD', label: 'Dólar (USD)' },
  { value: 'MXN', label: 'Peso mexicano (MXN)' },
  { value: 'ARS', label: 'Peso argentino (ARS)' },
  { value: 'COP', label: 'Peso colombiano (COP)' },
  { value: 'CLP', label: 'Peso chileno (CLP)' },
  { value: 'PEN', label: 'Sol (PEN)' },
];

export const TIMEZONES = [
  'Europe/Madrid', 'Atlantic/Canary', 'Europe/Lisbon', 'Europe/Paris',
  'Europe/Rome', 'Europe/Berlin', 'Europe/London', 'America/Mexico_City',
  'America/Argentina/Buenos_Aires', 'America/Bogota', 'America/Santiago',
  'America/Lima', 'America/New_York', 'UTC',
].map((value) => ({ value, label: value }));

/** Si el valor guardado no está en la lista, se añade para no perderlo al guardar. */
export function withCurrent(options, value) {
  if (!value || options.some((o) => o.value === value)) return options;
  return [...options, { value, label: value }];
}

export const labelOf = (options, value) => options.find((o) => o.value === value)?.label ?? value ?? '';
