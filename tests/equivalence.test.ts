import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryRepository } from '../demo/memoryRepository.ts';
import { SqliteRepository } from '../src/data/sqlite.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { migrate } from '../src/data/postgres/migrations.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { ReportsService } from '../src/services/reportsService.ts';
import type { Repository } from '../src/data/repository.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { POSTGRES_AVAILABLE, createTestDatabase, openPool } from './helpers/pgTestDb.ts';

/**
 * Motor financiero sin cambios: el MISMO escenario (cocina, compras con IVA y descuentos, recepción, anulación,
 * inventario, finanzas e informes) se ejecuta contra los tres repositorios y las salidas deben ser idénticas
 * (salvo los UUID, que se numeran por orden de aparición). Cubre la precisión de 12 decimales de extremo a extremo.
 */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const KEY_RE = /clave-[0-9a-z-]+/g;

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? '')}`);
  return r.value;
}

/** JSON con las claves de los objetos ordenadas: el orden de las claves no es significativo, el de las listas sí. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}

async function scenario(repo: Repository): Promise<string> {
  const clock = { t: new Date('2026-12-05T10:00:00.000Z').getTime() };
  const now = () => new Date(clock.t);
  const kitchen = new KitchenService({ repo, now });
  const purchasing = new PurchasingService({ repo, now });
  const finance = new FinanceService({ repo, now });
  const reports = new ReportsService({ kitchen, purchasing, finance, now });
  const out: Record<string, unknown> = {};

  const ing = async (over: Record<string, unknown>) => must(await kitchen.createIngredient({
    category: 'Verdura', supplier: '', purchasePrice: '2', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0', ...over }));
  const tomato = await ing({ name: 'Tomate', purchasePrice: '2.35', wastePct: '7.5' });
  const oil = await ing({ name: 'Aceite de oliva', category: 'Despensa', purchasePrice: '28.9', purchaseQuantity: '5', purchaseUnit: 'l', consumptionUnit: 'ml', supplier: 'Aceites Sur' });
  const flour = await ing({ name: 'Harina', category: 'Secos', purchasePrice: '0.1', purchaseQuantity: '3', wastePct: '0.333333333333' });
  clock.t += 60_000;
  must(await kitchen.createRecipe({
    name: 'Salsa de tomate', description: 'Base', category: 'Salsas', servings: 7, vatRatePct: '10', sellingPriceGross: '9.99', targetFoodCostPct: '28.5',
    lines: [{ ingredientId: tomato.id, quantity: '650', unit: 'g' }, { ingredientId: oil.id, quantity: '35', unit: 'ml' }, { ingredientId: flour.id, quantity: '0.015', unit: 'kg' }],
  }));
  clock.t += 60_000;
  must(await kitchen.updateIngredient(tomato.id, { name: 'Tomate', category: 'Verdura', supplier: '', purchasePrice: '2.61', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '7.5' }));

  const sup = must(await purchasing.createSupplier({ name: 'Frutas Pepe', taxId: 'b12345678', email: 'pepe@example.com' }));
  const line = (id: string, over: Record<string, unknown> = {}) => ({ ingredientId: id, quantity: '10', unit: 'kg', unitPrice: '2.4', discountPct: '0', vatPct: '10', ...over });
  const p1 = must(await purchasing.createPurchase({ supplierId: sup.id, date: '2026-12-05', documentNumber: 'F-1', lines: [line(tomato.id, { unitPrice: '2.4567', discountPct: '3.3' }), line(flour.id, { quantity: '25', unitPrice: '0.0987', vatPct: '4' })] })).purchase;
  clock.t += 60_000;
  out.received = must(await purchasing.receivePurchase(p1.id));
  clock.t += 60_000;
  const p2 = must(await purchasing.createPurchase({ supplierId: sup.id, date: '2026-12-06', lines: [line(oil.id, { quantity: '5', unit: 'l', unitPrice: '27.3333', vatPct: '10' })], receiveNow: true })).purchase;
  clock.t += 60_000;
  out.voided = must(await purchasing.voidPurchase(p2.id, { reason: 'Error de captura' }));
  out.movementTomato = must(await purchasing.listMovements(tomato.id));
  clock.t += 60_000;
  out.manual = must(await purchasing.registerMovement(flour.id, { type: 'waste', quantity: '250', unit: 'g', reason: 'Caducada' }));
  out.inventory = await purchasing.inventory();

  must(await finance.createEntry({ kind: 'income', date: '2026-12-02', category: 'Ventas en sala', description: 'Cenas', net: '1234.56', vatPct: '10', paymentMethod: 'card', notes: '' }));
  must(await finance.createEntry({ kind: 'expense', date: '2026-12-01', category: 'Alquiler', description: 'Local', net: '400.33', vatPct: '21', paymentMethod: 'transfer', notes: '' }));
  must(await finance.createEntry({ kind: 'expense', date: '2026-11-20', category: 'Suministros', description: 'Nov', net: '0.07', vatPct: '21', paymentMethod: null, notes: '' }));
  out.entries = must(await finance.listEntries({}));
  out.summary = must(await finance.summary({ month: '2026-12', months: 3 }));

  out.ingredients = await kitchen.listIngredients();
  out.recipes = await kitchen.listRecipes();
  out.dashboard = await kitchen.dashboard();
  out.history = must(await kitchen.priceHistory(tomato.id));
  out.suppliers = await purchasing.listSuppliers();
  out.purchases = must(await purchasing.listPurchases({}));
  for (const id of ['costs', 'inventory', 'purchases', 'movements', 'result']) out[`report_${id}`] = must(await reports.build(id, { from: '2026-12-01', to: '2026-12-31', month: '2026-12' } as never));

  let n = 0; const ids = new Map<string, string>(); const keys = new Map<string, string>();
  return JSON.stringify(canonical(out), null, 1).replace(UUID_RE, (m) => ids.get(m) ?? (ids.set(m, `<id${++n}>`), ids.get(m)!)).replace(KEY_RE, (m) => keys.get(m) ?? (keys.set(m, `<key${keys.size + 1}>`), keys.get(m)!));
}

describe('equivalencia del motor y los servicios entre repositorios', () => {
  const results: Record<string, string> = {};
  const cleanups: Array<() => Promise<void>> = [];
  before(async () => {
    const mem = new MemoryRepository(); results.memory = await scenario(mem);
    const dir = mkdtempSync(join(tmpdir(), 'brandium-eq-'));
    const sq = new SqliteRepository(join(dir, 'e.db')); results.sqlite = await scenario(sq); sq.close(); rmSync(dir, { recursive: true, force: true });
    if (POSTGRES_AVAILABLE) {
      const db = await createTestDatabase(); const pool = await openPool(db.url); await migrate(pool);
      const pg = new PostgresRepository(pool); results.postgres = await scenario(pg);
      cleanups.push(async () => { await pg.close(); await db.drop(); });
    }
  });
  after(async () => { for (const c of cleanups) await c(); });

  test('el escenario produce datos reales (no vacío)', () => {
    assert.ok(results.sqlite!.length > 5000);
    assert.match(results.sqlite!, /"received"/);
  });
  test('Memoria y SQLite dan resultados idénticos', () => { assert.equal(results.memory, results.sqlite); });
  test('PostgreSQL (real) da resultados idénticos a SQLite', { skip: POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida' }, () => {
    assert.equal(results.postgres, results.sqlite);
  });
});
