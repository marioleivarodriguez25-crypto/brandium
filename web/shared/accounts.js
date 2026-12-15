/** Tipos y reglas compartidas de cuentas, permisos y ajustes del negocio (Fase 7). */
export const ROLES = ['owner', 'manager', 'viewer'];
export const ROLE_LABELS = { owner: 'Propietario', manager: 'Gestor', viewer: 'Solo lectura' };
export const ROLE_RANK = { viewer: 1, manager: 2, owner: 3 };
export const DEFAULT_SETTINGS = {
    businessName: '',
    legalName: '',
    taxId: '',
    address: '',
    phone: '',
    email: '',
    defaultVatPct: '10',
    defaultTargetFoodCostPct: '30',
    monthlyIncomeTarget: null,
    establishmentType: '',
    country: 'ES',
    currency: 'EUR',
    timezone: 'Europe/Madrid',
    employeesCount: '',
    locationsCount: '1',
    serviceType: '',
    fiscalRegime: '',
    costPreferences: '',
};
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;
