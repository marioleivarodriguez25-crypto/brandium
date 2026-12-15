import type { AccountsStore } from '../data/accountsStore.ts';
import { DEFAULT_SETTINGS, type BusinessSettings } from '../shared/accounts.ts';
import { decimal, isRecord, text } from '../shared/validation.ts';
import type { FieldErrors } from '../shared/types.ts';
import { fail, ok, type ServiceResult } from './result.ts';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_PATTERN = /^[0-9+\-().\s]+$/;
export const VAT_CHOICES = ['0', '4', '10', '21'];
export const ESTABLISHMENT_TYPES = ['', 'restaurante', 'bar', 'cafeteria', 'bar-restaurante', 'cocina-central', 'otro'];
export const SERVICE_TYPES = ['', 'mesa', 'barra', 'delivery', 'takeaway', 'mixto'];
export const FISCAL_REGIMES = ['', 'general', 'simplificado', 'recargo-equivalencia', 'otro'];
export const COST_PREFERENCES = ['', 'food-cost', 'prime-cost', 'margen', 'resultado'];

export function validateSettings(input: unknown): { ok: true; value: BusinessSettings } | { ok: false; errors: FieldErrors } {
  if (!isRecord(input)) return { ok: false, errors: { _: 'Datos no válidos' } };
  const errors: FieldErrors = {};
  const businessName = text(input, 'businessName', 'El nombre del negocio', 120, errors, true);
  const legalName = text(input, 'legalName', 'La razón social', 160, errors, false);
  const address = text(input, 'address', 'La dirección', 240, errors, false);
  let taxId = text(input, 'taxId', 'El CIF/NIF', 40, errors, false);
  if (taxId) {
    taxId = taxId.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-Z0-9]{5,20}$/.test(taxId)) errors.taxId = 'El CIF/NIF debe tener entre 5 y 20 letras o números';
  }
  const phone = text(input, 'phone', 'El teléfono', 30, errors, false);
  if (phone && !PHONE_PATTERN.test(phone)) errors.phone = 'El teléfono solo puede llevar números, espacios y + - ( ) .';
  const email = text(input, 'email', 'El correo electrónico', 160, errors, false);
  if (email && !EMAIL_PATTERN.test(email)) errors.email = 'El correo electrónico no es válido';

  let defaultVatPct = '';
  const vat = typeof input.defaultVatPct === 'number' ? String(input.defaultVatPct) : input.defaultVatPct;
  if (typeof vat !== 'string' || !VAT_CHOICES.includes(vat.trim())) errors.defaultVatPct = 'El IVA debe ser 0, 4, 10 o 21';
  else defaultVatPct = vat.trim();

  const defaultTargetFoodCostPct = decimal(input.defaultTargetFoodCostPct, 'defaultTargetFoodCostPct', 'El Food Cost objetivo', errors, { min: 0, minExclusive: true, max: 100 });

  let monthlyIncomeTarget: string | null = null;
  const t = input.monthlyIncomeTarget;
  if (t !== undefined && t !== null && !(typeof t === 'string' && t.trim() === '')) {
    const v = decimal(t, 'monthlyIncomeTarget', 'El objetivo de ingresos', errors, { min: 0, minExclusive: true, max: 100000000 });
    monthlyIncomeTarget = v === '' ? null : v;
  }

  // Perfil del establecimiento (S5): todo opcional salvo valores por defecto seguros;
  // el onboarding puede pausarse sin obligar a rellenar datos no imprescindibles.
  const choice = (key: string, label: string, allowed: string[], fallback = ''): string => {
    const v = input[key];
    if (v === undefined || v === null || v === '') return fallback;
    if (typeof v !== 'string' || !allowed.includes(v)) { errors[key] = `${label} no es válido`; return fallback; }
    return v;
  };
  const establishmentType = choice('establishmentType', 'El tipo de establecimiento', ESTABLISHMENT_TYPES);
  const serviceType = choice('serviceType', 'El tipo de servicio', SERVICE_TYPES);
  const fiscalRegime = choice('fiscalRegime', 'El régimen fiscal', FISCAL_REGIMES);
  const costPreferences = choice('costPreferences', 'La preferencia de costes', COST_PREFERENCES);
  const countryRaw = text(input, 'country', 'El país', 2, errors, false).toUpperCase();
  const country = countryRaw || 'ES';
  if (!/^[A-Z]{2}$/.test(country)) errors.country = 'El país debe ser un código de 2 letras (p. ej. ES)';
  const currencyRaw = text(input, 'currency', 'La moneda', 3, errors, false).toUpperCase();
  const currency = currencyRaw || 'EUR';
  if (!/^[A-Z]{3}$/.test(currency)) errors.currency = 'La moneda debe ser un código de 3 letras (p. ej. EUR)';
  const timezone = text(input, 'timezone', 'La zona horaria', 64, errors, false) || 'Europe/Madrid';
  try { new Intl.DateTimeFormat('es-ES', { timeZone: timezone }); }
  catch { errors.timezone = 'La zona horaria no es válida (p. ej. Europe/Madrid)'; }
  const count = (key: string, label: string, max: number, fallback = ''): string => {
    const v = input[key];
    if (v === undefined || v === null || v === '') return fallback;
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isInteger(n) || n < 0 || n > max) { errors[key] = `${label} debe ser un número entero entre 0 y ${max}`; return fallback; }
    return String(n);
  };
  const employeesCount = count('employeesCount', 'El número de empleados', 100000);
  const locationsCount = count('locationsCount', 'El número de establecimientos', 1000, '1');

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { businessName, legalName, taxId, address, phone, email, defaultVatPct, defaultTargetFoodCostPct, monthlyIncomeTarget,
    establishmentType, country, currency, timezone, employeesCount, locationsCount, serviceType, fiscalRegime, costPreferences } };
}

/** Datos del negocio y objetivos. Los valores por defecto alimentan los formularios; no reescriben datos existentes. */
export class SettingsService {
  private readonly store: AccountsStore;
  private readonly now: () => Date;
  constructor(store: AccountsStore, now: () => Date = () => new Date()) {
    this.store = store;
    this.now = now;
  }

  async get(): Promise<BusinessSettings> {
    const raw = await this.store.getSettings();
    const base: BusinessSettings = { ...DEFAULT_SETTINGS };
    for (const k of Object.keys(base) as (keyof BusinessSettings)[]) {
      if (k === 'monthlyIncomeTarget') base[k] = raw[k] ? raw[k]! : null;
      else if (raw[k] !== undefined) base[k] = raw[k]!;
    }
    return base;
  }

  async update(input: unknown): Promise<ServiceResult<BusinessSettings>> {
    const v = validateSettings(input);
    if (!v.ok) return fail(400, 'Revisa los datos', { errors: v.errors });
    const flat: Record<string, string> = {};
    for (const [k, val] of Object.entries(v.value)) flat[k] = val ?? '';
    await this.store.setSettings(flat, this.now().toISOString());
    return ok(await this.get());
  }
}
