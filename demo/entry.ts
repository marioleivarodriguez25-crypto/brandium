/**
 * Brandium · demo completa en el navegador.
 * Ejecuta el MISMO código de servidor que la aplicación real (servicios, validación, permisos, auditoría,
 * rutas HTTP) sobre un repositorio en memoria, y se engancha a `fetch` para las llamadas a /api.
 * Los datos se siembran al arrancar con fechas relativas a hoy y se reinician al recargar la página.
 */
import { MemoryRepository } from './memoryRepository.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { ReportsService } from '../src/services/reportsService.ts';
import { AdvisorService } from '../src/services/advisorService.ts';
import { AuthService } from '../src/services/authService.ts';
import { DevLogMailer } from '../src/services/mailer.ts';
import { AuditService } from '../src/services/auditService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { BackupService } from './demoBackup.ts';
import { createApp } from '../src/server/http.ts';
import { BillingService } from '../src/services/billingService.ts';
import { ExperienceService } from '../src/services/experienceService.ts';
import { PrivacyService } from '../src/services/privacyService.ts';
import { BetaService } from '../src/services/betaService.ts';
import { SalesService } from '../src/services/salesService.ts';
import { SmartImportService } from '../src/services/smartImportService.ts';
import { ScheduledReportsService } from '../src/services/scheduledReportsService.ts';
import { DepositsService } from '../src/services/depositsService.ts';
import { LocationsService } from '../src/services/locationsService.ts';
import { SupplierDirectoryService } from '../src/services/supplierDirectoryService.ts';
import { UnconfiguredMailer } from '../src/services/mailer.ts';
import { demoBillingConfig } from '../src/billing/config.ts';
import { UnconfiguredStripeClient } from '../src/billing/stripeClient.ts';

// Buffer mínimo (solo lo que usa la capa HTTP: concat y toString utf8).
class Buf extends Uint8Array {
  static concat(list: Uint8Array[]): Buf {
    const out = new Buf(list.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of list) { out.set(c, o); o += c.length; }
    return out;
  }
  override toString(): string { return new TextDecoder().decode(this); }
}
// Solo en el navegador: si ya hay un Buffer real (humo de CI en Node), no se
// pisa, porque el fetch de Node lo necesita completo (alloc, byteLength…).
if (typeof (globalThis as { Buffer?: unknown }).Buffer === 'undefined') {
  (globalThis as unknown as { Buffer: unknown }).Buffer = Buf;
}

export const DEMO_PASSWORD = 'Demo-brandium-26';
export const DEMO_ACCOUNTS = [
  { role: 'owner', label: 'Propietario', name: 'Ana García', email: 'propietario@brandium.demo', note: 'Todo: usuarios, ajustes, actividad y datos.' },
  { role: 'manager', label: 'Gestor', name: 'Leo Martín', email: 'gestor@brandium.demo', note: 'Crea y edita datos; no administra usuarios.' },
  { role: 'viewer', label: 'Solo lectura', name: 'Vera Soler', email: 'lectura@brandium.demo', note: 'Consulta, informes, Brandium AI y simulador.' },
] as const;

const repo = new MemoryRepository();
const kitchen = new KitchenService({ repo });
const purchasing = new PurchasingService({ repo, locations: repo });
const finance = new FinanceService({ repo, locations: repo });
const reports = new ReportsService({ kitchen, purchasing, finance, locations: repo });
const advisor = new AdvisorService({ repo, kitchen, purchasing, finance });
// Demo: hash trivial (scrypt no existe en el navegador). Las contraseñas de la demo son públicas.
// Demo: el correo se escribe en la consola del navegador (no se envía nada); así el
// registro con verificación se puede probar copiando el enlace del log.
const auth = new AuthService({
  store: repo, hash: async (p) => `demo:${p}`, verify: async (p, h) => h === `demo:${p}`,
  // 2FA en la demo: clave de cifrado efímera generada en la pestaña (cuentas
  // ficticias, datos solo en memoria; al recargar desaparecen clave y 2FA).
  twoFactorEncryptionKey: crypto.getRandomValues(new Uint8Array(32)),
  // Entorno explícito: el bundler puede sustituir process.env.NODE_ENV por
  // «production» y el correo de desarrollo se negaría a construirse.
  mailer: new DevLogMailer({ env: { NODE_ENV: 'development' } }), appBaseUrl: '',
});
// Facturación en la demo: planes visibles, pagos imposibles (sin claves de Stripe).
const billing = new BillingService({
  store: repo,
  stripe: new UnconfiguredStripeClient(),
  config: demoBillingConfig(),
  countMembers: async (tenantId) => (await repo.listMembers(tenantId)).length,
});
const settings = new SettingsService(repo);
const audit = new AuditService(repo);
const deposits = new DepositsService({ store: repo, locations: repo, suppliers: repo });
const locations = new LocationsService({
  store: repo, sales: repo, repo, deposits: repo,
  assertCanAddLocation: (tenantId, activeCount) => billing.assertCanAddLocation(tenantId, activeCount),
});
const supplierDirectory = new SupplierDirectoryService({ store: repo, suppliers: repo });
const experience = new ExperienceService({ store: repo, settings, kitchen, purchasing, finance, audit, billing, deposits });
const privacy = new PrivacyService({
  store: repo, privacy: repo, repo, settings, billing: repo, locations: repo,
  sales: repo, scheduledReports: repo, deposits: repo, supplierDirectory: repo, smartImport: repo, beta: repo,
  confirmPassword: (userId, password) => auth.confirmPassword(userId, password),
});
const beta = new BetaService({ beta: repo, store: repo, repo, experience, billing });
const sales = new SalesService({ sales: repo, locations: repo, repo, kitchen });
const smartImport = new SmartImportService({
  repo, locations: repo, store: repo, salesStore: repo, sales, kitchen, purchasing, settings,
});
// Demo: sin proveedor de correo real; los informes programados quedan para descargar.
const scheduledReports = new ScheduledReportsService({ store: repo, reports, locations: repo, mailer: new UnconfiguredMailer({ log: () => {} }) });
const admin = { auth, settings, audit, backup: new BackupService(), billing, experience, privacy, beta, sales, smartImport, scheduledReports, deposits, locations, supplierDirectory };
const app = createApp(kitchen, '/', purchasing, finance, reports, advisor, admin as never) as unknown as {
  __handler: (req: unknown, res: unknown) => Promise<void>;
};

// ───── "Red" en memoria ─────
interface Reply { status: number; headers: Record<string, string | string[]>; body: Uint8Array | null }

async function handle(method: string, url: string, headers: Record<string, string>, body?: string): Promise<Reply> {
  const bytes = body === undefined ? null : new TextEncoder().encode(body);
  const lower: Record<string, string> = { host: 'demo.local', ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) };
  if (bytes) lower['content-length'] = String(bytes.length);
  const req = {
    method, url, headers: lower, socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { if (bytes) yield bytes; },
  };
  return new Promise<Reply>((resolve, reject) => {
    const res = {
      statusCode: 200, headersSent: false, headers: {} as Record<string, string | string[]>,
      // La capa HTTP (S7) pone X-Request-Id con setHeader antes de responder:
      // la respuesta simulada debe comportarse como la de Node, y writeHead
      // fusiona con lo ya puesto en vez de pisarlo.
      setHeader(name: string, value: string | string[]) { this.headers[name] = value; return this; },
      getHeader(name: string) { return this.headers[name]; },
      writeHead(status: number, h: Record<string, string | string[]> = {}) { this.statusCode = status; this.headers = { ...this.headers, ...h }; this.headersSent = true; return this; },
      end(payload?: string | Uint8Array) {
        const b = payload === undefined || payload === '' ? null : typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
        resolve({ status: this.statusCode, headers: this.headers, body: b });
      },
    };
    app.__handler(req, res).then(() => { if (!res.headersSent) resolve({ status: 500, headers: {}, body: null }); }, reject);
  });
}

// ───── Siembra (por la propia API, con usuarios reales: así el registro de actividad sale poblado) ─────
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = new Date();
const daysAgo = (n: number) => iso(new Date(today.getFullYear(), today.getMonth(), today.getDate() - n));
const monthDate = (monthsBack: number, day: number) => {
  const first = new Date(today.getFullYear(), today.getMonth() - monthsBack, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const d = monthsBack === 0 ? Math.min(day, today.getDate()) : Math.min(day, last);
  return iso(new Date(first.getFullYear(), first.getMonth(), d));
};

async function seed(): Promise<void> {
  const tokens: Record<string, string> = {};
  const setup = await auth.setup({ name: DEMO_ACCOUNTS[0].name, email: DEMO_ACCOUNTS[0].email, password: DEMO_PASSWORD });
  if (!setup.ok) throw new Error('siembra: alta del propietario');
  tokens.owner = setup.value.token;
  for (const a of DEMO_ACCOUNTS.slice(1)) await auth.createUser({ name: a.name, email: a.email, password: DEMO_PASSWORD, role: a.role });
  const mgr = await auth.login({ email: DEMO_ACCOUNTS[1].email, password: DEMO_PASSWORD }, 'seed');
  if (!mgr.ok) throw new Error('siembra: login del gestor');
  tokens.manager = mgr.value.token;

  const call = async (who: 'owner' | 'manager', method: string, path: string, body?: unknown) => {
    const r = await handle(method, path, {
      cookie: `brandium_session=${tokens[who]}; brandium_csrf=demo-csrf`,
      'x-csrf-token': 'demo-csrf',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    }, body === undefined ? undefined : JSON.stringify(body));
    const text = r.body ? new TextDecoder().decode(r.body) : '';
    if (r.status >= 400) throw new Error(`siembra ${method} ${path}: ${r.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };

  await call('owner', 'PUT', '/api/settings', {
    businessName: 'Casa Lola', legalName: 'Casa Lola Restauración, S.L.', taxId: 'B12345678', address: 'C/ Mayor 14, 28013 Madrid',
    phone: '+34 910 000 000', email: 'hola@casalola.example', defaultVatPct: '10', defaultTargetFoodCostPct: '30', monthlyIncomeTarget: '14000',
  });
  await call('owner', 'POST', '/api/demo');
  // Provincia del local (Madrid) para que Descubrir arranque filtrado;
  // las fichas de la demo son ficticias (isExample) y viven solo en memoria.
  const locs = await call('owner', 'GET', '/api/locations') as { locations: { id: string; isPrimary: boolean }[] };
  const primaryLoc = locs.locations.find((l) => l.isPrimary) ?? locs.locations[0];
  if (primaryLoc) await call('owner', 'PATCH', `/api/locations/${primaryLoc.id}`, { provinceCode: '28' });
  const ing = await call('manager', 'GET', '/api/ingredients') as { id: string; name: string; purchaseUnit: string; purchaseQuantity: string; category: string; consumptionUnit: string; wastePct: string }[];
  const I = (n: string) => ing.find((i) => i.name.startsWith(n))!;

  const sup = async (name: string, extra: object) => (await call('manager', 'POST', '/api/suppliers', { name, ...extra })) as { id: string };
  const s1 = await sup('Frutas Pepe', { contactName: 'Pepe Ruiz', email: 'pedidos@frutaspepe.example', phone: '600 000 001' });
  const s2 = await sup('Distribuciones Mar y Tierra', { contactName: 'Lucía Gómez', email: 'ventas@martierra.example', phone: '600 000 002' });
  const s3 = await sup('Aceites del Sur', { contactName: 'Andrés Vega', phone: '600 000 003' });

  let k = 0;
  const key = () => `demo-seed-${++k}-${Math.random().toString(36).slice(2, 10)}`;
  const L = (n: string, q: string, u: string, p: string, v = '4') => ({ ingredientId: I(n).id, quantity: q, unit: u, unitPrice: p, discountPct: '0', vatPct: v });
  const mk = async (sid: string, date: string, doc: string, lines: object[], receive: boolean) => {
    const p = await call('manager', 'POST', '/api/purchases', { idempotencyKey: key(), supplierId: sid, date, documentNumber: doc, notes: '', lines, receiveNow: false });
    if (receive) await call('manager', 'POST', `/api/purchases/${p.purchase.id}/receive`, { idempotencyKey: key() });
    return p.purchase.id as string;
  };
  // Compras de volumen de meses anteriores y del actual (a precios base: las subidas llegan después, con las compras recientes).
  for (const back of [3, 2, 1, 0]) {
    const n = back === 0 ? 0.35 : 1; // el mes en curso va a medias
    const q = (v: number) => String(Math.round(v * n));
    await mk(s2.id, monthDate(back, 6), `MT-${back}-1`, [L('Pechuga', q(110), 'kg', '7.60'), L('Salmón', q(55), 'kg', '21.00'), L('Queso', q(18), 'kg', '19.50')], true);
    await mk(s1.id, monthDate(back, 8), `FP-${back}-1`, [L('Tomate', q(140), 'kg', '2.40', '10'), L('Cebolla', q(90), 'kg', '1.20', '10'), L('Patata', q(180), 'kg', '0.80', '10'), L('Lechuga', q(90), 'ud', '0.95', '10')], true);
    await mk(s3.id, monthDate(back, 10), `AS-${back}-1`, [L('Aceite', q(55), 'l', '6.40', '10'), L('Huevos', q(55), 'docena', '2.60')], true);
  }
  await mk(s1.id, daysAgo(27), 'ALB-0101', [L('Tomate', '5', 'kg', '2.40', '10'), L('Cebolla', '10', 'kg', '1.20', '10'), L('Patata', '10', 'kg', '0.80', '10')], true);
  await mk(s2.id, daysAgo(25), 'FAC-2210', [L('Pechuga', '5', 'kg', '7.60'), L('Salmón', '4', 'kg', '21.00'), L('Queso', '2', 'kg', '19.50')], true);
  await mk(s3.id, daysAgo(22), 'A-77', [L('Aceite', '10', 'l', '6.40', '10'), L('Huevos', '10', 'docena', '2.60')], true);
  await mk(s1.id, daysAgo(6), 'ALB-0150', [L('Tomate', '10', 'kg', '2.64', '10'), L('Cebolla', '10', 'kg', '1.10', '10')], true);
  const dup = await mk(s2.id, daysAgo(4), 'FAC-2290', [L('Salmón', '3', 'kg', '23.50')], true);
  await call('manager', 'POST', `/api/purchases/${dup}/void`, { idempotencyKey: key(), reason: 'Pedido duplicado por error' });
  await mk(s3.id, daysAgo(2), 'A-91', [L('Aceite', '10', 'l', '6.90', '10')], false);
  await mk(s1.id, daysAgo(1), 'ALB-0161', [L('Lechuga', '20', 'ud', '0.95', '10'), L('Patata', '20', 'kg', '0.85', '10')], false);

  const inv = await call('manager', 'GET', '/api/inventory') as { rows: { ingredientId: string; name: string; stock: string }[] };
  const stockOf = (n: string) => Number(inv.rows.find((r) => r.name.startsWith(n))?.stock ?? 0);
  const mv = (n: string, b: object) => call('manager', 'POST', `/api/ingredients/${I(n).id}/movements`, { idempotencyKey: key(), ...b });
  await mv('Tomate', { type: 'waste', quantity: '1.5', unit: 'kg', reason: 'Producto pasado' });
  await mv('Salmón', { type: 'manual_out', quantity: '2', unit: 'kg', reason: 'Consumo de servicio' });
  // Para que el Dashboard y el Inventario tengan algo que avisar: la pechuga se queda por debajo de su mínimo.
  await mv('Pechuga', { type: 'manual_out', quantity: String(Math.max(0, stockOf('Pechuga') - 4)), unit: 'kg', reason: 'Consumo de servicio del mes' });
  await call('manager', 'PUT', `/api/ingredients/${I('Tomate').id}/min-stock`, { minStock: '8', unit: 'kg' });
  await call('manager', 'PUT', `/api/ingredients/${I('Aceite').id}/min-stock`, { minStock: '3', unit: 'l' });
  await call('manager', 'PUT', `/api/ingredients/${I('Pechuga').id}/min-stock`, { minStock: '6', unit: 'kg' });
  const q = I('Queso de cabra');
  await call('manager', 'PUT', `/api/ingredients/${q.id}`, {
    name: q.name, category: q.category, supplierId: null, supplier: null, purchasePrice: '22.80',
    purchaseQuantity: q.purchaseQuantity, purchaseUnit: q.purchaseUnit, consumptionUnit: q.consumptionUnit, wastePct: q.wastePct,
  });

  const e = (kind: string, date: string, category: string, net: string, description: string, vatPct = '10', paymentMethod = 'card') =>
    call('manager', 'POST', '/api/finance/entries', { kind, date, category, net, description, vatPct, paymentMethod, notes: '' });
  const sales = [[3, '4300', '4650', '4400'], [2, '4500', '4350', '4700'], [1, '4450', '4800', '4900']] as const;
  for (const [back, a, b, c] of sales) {
    await e('income', monthDate(back, 9), 'Ventas en sala', a, 'Servicios de la primera decena');
    await e('income', monthDate(back, 19), 'Ventas en sala', b, 'Servicios de la segunda decena');
    await e('income', monthDate(back, 27), 'Ventas en sala', c, 'Cierre de mes');
    await e('income', monthDate(back, 15), 'Delivery', String(Math.round(Number(a) * 0.27)), 'Plataforma de reparto');
  }
  await e('income', monthDate(0, 2), 'Ventas en sala', '2900', 'Servicios de la semana');
  await e('income', monthDate(0, 5), 'Ventas en sala', '3100', 'Servicios de la semana');
  await e('income', monthDate(0, 4), 'Delivery', '640', 'Plataforma de reparto');
  for (const back of [3, 2, 1, 0]) {
    // En el mes en curso solo existe lo que ya ha vencido (las nóminas del 28 aún no).
    const due = (day: number) => back > 0 || today.getDate() >= day;
    if (due(1)) await e('expense', monthDate(back, 1), 'Alquiler', '1800', 'Local', '21', 'transfer');
    if (due(28)) await e('expense', monthDate(back, 28), 'Personal', '4100', 'Nóminas', '0', 'transfer');
    if (due(3)) await e('expense', monthDate(back, 3), 'Suministros', String(300 + back * 17), 'Luz y agua', '21', 'transfer');
  }
}

// ───── fetch en memoria con jar de cookies ─────
const jar = new Map<string, string>();
const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
  if (!url.startsWith('/api/') && !url.startsWith('api/')) return realFetch(input, init);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = { ...((init?.headers as Record<string, string> | undefined) ?? {}) };
  if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const body = typeof init?.body === 'string' ? init.body : init?.body ? new TextDecoder().decode(await new Response(init.body as BodyInit).arrayBuffer()) : undefined;
  // Como haría api.js leyendo document.cookie: la cabecera CSRF sale de la cookie del jar.
  const csrf = jar.get('brandium_csrf');
  if (csrf && method !== 'GET' && !headers['x-csrf-token']) headers['x-csrf-token'] = csrf;
  const r = await handle(method, url.startsWith('/') ? url : `/${url}`, headers, body);
  const set = r.headers['Set-Cookie'];
  for (const cookie of Array.isArray(set) ? set : set ? [set] : []) {
    const [pair = ''] = cookie.split(';');
    const i = pair.indexOf('=');
    if (/Max-Age=0/i.test(cookie)) jar.delete(pair.slice(0, i));
    else jar.set(pair.slice(0, i), pair.slice(i + 1));
  }
  const out: Record<string, string> = {};
  for (const [h, v] of Object.entries(r.headers)) if (h.toLowerCase() === 'content-type' && typeof v === 'string') out[h] = v;
  return new Response(r.status === 204 ? null : r.body, { status: r.status, headers: out });
};

(window as unknown as { __demoReady: Promise<void> }).__demoReady = seed();
