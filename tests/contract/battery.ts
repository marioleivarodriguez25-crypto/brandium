import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Repository } from '../../src/data/repository.ts';
import type { AccountsStore } from '../../src/data/accountsStore.ts';
import type { LocationsStore } from '../../src/locations/store.ts';
import { DEFAULT_TENANT_ID } from '../../src/shared/tenancy.ts';
import * as f from './fixtures.ts';

export type Store = Repository & AccountsStore & LocationsStore;
export interface Harness {
  repo: Store;
  /** Cierra y vuelve a abrir contra los mismos datos. Solo si el almacenamiento es duradero. */
  reopen?: () => Promise<Store>;
  cleanup(): Promise<void>;
}

/** Capacidades que NO todos los repositorios tienen; cada una se prueba aparte donde existe. */
export interface Caps {
  /** Restricciones CHECK a nivel de base de datos (solo PostgreSQL; en SQLite/Memoria las valida la capa de servicios). */
  dbChecks: boolean;
  /** Las transacciones concurrentes de nivel superior se serializan (SQLite y PostgreSQL; Memoria es de un solo usuario). */
  serialTx: boolean;
  /** Los datos sobreviven a cerrar y reabrir (SQLite en fichero, PostgreSQL). */
  durable: boolean;
}

const rejects = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: Error) => re.test(e.message));

/**
 * Batería de contrato: la MISMA para MemoryRepository, SqliteRepository y PostgresRepository.
 * Cualquier diferencia de comportamiento observable por la aplicación es un fallo.
 */
export function defineContract(label: string, open: () => Promise<Harness>, opts: { skip?: string | false; caps?: Partial<Caps> } = {}): void {
  const caps: Caps = { dbChecks: false, serialTx: true, durable: false, ...opts.caps };
  describe(`contrato: ${label}`, { skip: opts.skip || false }, () => {
    let h: Harness;
    let r: Store;
    before(async () => { h = await open(); r = h.repo; });
    after(async () => { await h.cleanup(); });
    const primaryId = async (): Promise<string> => {
      const primary = (await r.listLocations()).find((l) => l.isPrimary);
      assert.ok(primary, 'toda empresa tiene local principal');
      return primary.id;
    };

    test('ingredientes: CRUD, orden alfabético sin distinguir mayúsculas y ausentes', async () => {
      const a = f.ingredient({ name: 'zanahoria x1' });
      const b = f.ingredient({ name: 'Albahaca x1' });
      await r.createIngredient(a); await r.createIngredient(b);
      assert.deepEqual(await r.getIngredient(a.id), a);
      const names = (await r.listIngredients()).map((i) => i.name).filter((n) => n.endsWith('x1'));
      assert.deepEqual(names, ['Albahaca x1', 'zanahoria x1']);
      assert.equal(await r.updateIngredient({ ...a, category: 'Verdura', updatedAt: '2026-03-02T00:00:00.000Z' }), true);
      assert.equal((await r.getIngredient(a.id))!.category, 'Verdura');
      assert.equal(await r.updateIngredient(f.ingredient()), false);
      assert.equal(await r.getIngredient(f.uuid()), null);
      assert.equal(await r.deleteIngredient(a.id), true);
      assert.equal(await r.deleteIngredient(a.id), false);
      assert.equal(await r.getIngredient(a.id), null);
    });

    test('ingredientes: claves ajenas y validaciones de la base', async () => {
      if (caps.dbChecks) await rejects(r.createIngredient(f.ingredient({ purchasePrice: '-1' })), /CHECK|constraint/i);
      if (caps.dbChecks) await rejects(r.createIngredient(f.ingredient({ purchaseQuantity: '0' })), /CHECK|constraint/i);
      if (caps.dbChecks) await rejects(r.createIngredient(f.ingredient({ wastePct: '100' })), /CHECK|constraint/i);
      if (caps.dbChecks) await rejects(r.createIngredient(f.ingredient({ purchaseUnit: 'lb' as never })), /CHECK|constraint/i);
      await rejects(r.createIngredient(f.ingredient({ supplierId: f.uuid() })), /FOREIGN KEY/i);
    });

    test('proveedores: CRUD, búsqueda por nombre, único y dependencias', async () => {
      const s = f.supplier({ name: 'Makro Test', taxId: 'B123', email: 'a@b.c' });
      await r.createSupplier(s);
      assert.deepEqual(await r.getSupplier(s.id), s);
      assert.equal((await r.findSupplierByName('makro TEST'))!.id, s.id);
      assert.equal(await r.findSupplierByName('no existe'), null);
      await rejects(r.createSupplier(f.supplier({ name: 'MAKRO test' })), /UNIQUE/i);
      assert.equal(await r.updateSupplier({ ...s, active: false, phone: '600' }), true);
      assert.equal((await r.getSupplier(s.id))!.active, false);
      const ing = f.ingredient({ supplierId: s.id });
      await r.createIngredient(ing);
      assert.deepEqual(await r.supplierDependencies(s.id), { ingredients: 1, purchases: 0, deposits: 0 });
      await rejects(r.deleteSupplier(s.id), /FOREIGN KEY/i);
      await r.deleteIngredient(ing.id);
      assert.equal(await r.deleteSupplier(s.id), true);
      assert.equal(await r.deleteSupplier(s.id), false);
    });

    test('recetas: líneas conservan orden, se reemplazan al actualizar y se borran en cascada', async () => {
      const i1 = f.ingredient(); const i2 = f.ingredient(); const i3 = f.ingredient();
      for (const i of [i1, i2, i3]) await r.createIngredient(i);
      const rec = f.recipe([
        { ingredientId: i2.id, quantity: '100', unit: 'g' }, { ingredientId: i1.id, quantity: '0.5', unit: 'kg' }, { ingredientId: i3.id, quantity: '2', unit: 'ud' },
      ]);
      await r.createRecipe(rec);
      assert.deepEqual(await r.getRecipe(rec.id), rec);
      assert.deepEqual((await r.recipesUsingIngredient(i1.id)).map((x) => x.id), [rec.id]);
      const upd = { ...rec, lines: [rec.lines[2]!, rec.lines[0]!], servings: 6, sellingPriceGross: null, updatedAt: '2026-03-02T00:00:00.000Z' };
      assert.equal(await r.updateRecipe(upd), true);
      assert.deepEqual(await r.getRecipe(rec.id), upd);
      assert.deepEqual(await r.recipesUsingIngredient(i1.id), []);
      assert.equal(await r.updateRecipe(f.recipe()), false);
      assert.equal((await r.listRecipes()).some((x) => x.id === rec.id), true);
      assert.equal(await r.deleteRecipe(rec.id), true);
      assert.equal(await r.getRecipe(rec.id), null);
      assert.equal(await r.deleteRecipe(rec.id), false);
    });

    test('recetas: un ingrediente en uso no se puede borrar; línea con ingrediente inexistente falla y no deja rastro', async () => {
      const i = f.ingredient(); await r.createIngredient(i);
      const rec = f.recipe([{ ingredientId: i.id, quantity: '10', unit: 'g' }]);
      await r.createRecipe(rec);
      await rejects(r.deleteIngredient(i.id), /FOREIGN KEY/i);
      const bad = f.recipe([{ ingredientId: f.uuid(), quantity: '10', unit: 'g' }]);
      await rejects(r.createRecipe(bad), /FOREIGN KEY/i);
      assert.equal(await r.getRecipe(bad.id), null, 'la receta no debe quedar a medias');
      if (caps.dbChecks) await rejects(r.createRecipe(f.recipe([], { servings: 0 })), /CHECK|constraint/i);
      if (caps.dbChecks) await rejects(r.createRecipe(f.recipe([], { vatRatePct: '15' })), /CHECK|constraint/i);
      if (caps.dbChecks) await rejects(r.createRecipe(f.recipe([{ ingredientId: i.id, quantity: '0', unit: 'g' }])), /CHECK|constraint/i);
      await r.deleteRecipe(rec.id);
      assert.equal(await r.deleteIngredient(i.id), true);
    });

    test('histórico de precios: orden cronológico, por ingrediente y global, y borrado en cascada', async () => {
      const i = f.ingredient(); await r.createIngredient(i);
      const h2 = f.history(i.id, { recordedAt: '2026-03-03T10:00:00.000Z', purchasePrice: '13.00' });
      const h1 = f.history(i.id, { recordedAt: '2026-03-02T10:00:00.000Z' });
      await r.addPriceHistory(h2); await r.addPriceHistory(h1);
      assert.deepEqual((await r.listPriceHistory(i.id)).map((x) => x.id), [h1.id, h2.id]);
      assert.deepEqual((await r.listAllPriceHistory()).filter((x) => x.ingredientId === i.id).map((x) => x.id), [h1.id, h2.id]);
      await rejects(r.addPriceHistory(f.history(f.uuid())), /FOREIGN KEY/i);
      if (caps.dbChecks) await rejects(r.addPriceHistory(f.history(i.id, { source: 'otro' as never })), /CHECK|constraint/i);
      await r.deleteIngredient(i.id);
      assert.deepEqual(await r.listPriceHistory(i.id), []);
    });

    test('existencias y movimientos: libro inmutable, orden, filtros, idempotencia', async () => {
      const i = f.ingredient(); await r.createIngredient(i);
      assert.equal(await r.setIngredientStock(i.id, '1000', '2026-03-02T00:00:00.000Z'), true);
      assert.equal((await r.getIngredient(i.id))!.stockBase, '1000');
      assert.equal(await r.setIngredientStock(f.uuid(), '1', '2026-03-02T00:00:00.000Z'), false);
      const m1 = f.movement(i.id, { idempotencyKey: 'k-contract-1', locationId: await primaryId(), createdAt: '2026-03-02T10:00:00.000Z' });
      const m2 = f.movement(i.id, { type: 'waste', quantityBase: '-200', quantity: '200', unit: 'g', stockBeforeBase: '1000', stockAfterBase: '800',
        reason: 'caducado', actor: 'ana', createdAt: '2026-03-02T10:00:00.000Z' });
      await r.addMovement(m1); await r.addMovement(m2);
      assert.deepEqual((await r.listMovements({ ingredientId: i.id })).map((m) => m.id), [m2.id, m1.id], 'más recientes primero; empate por orden de inserción');
      assert.equal((await r.listMovements({ ingredientId: i.id, limit: 1 })).length, 1);
      assert.deepEqual(await r.findMovementByKey('k-contract-1'), m1);
      assert.equal(await r.findMovementByKey('nope'), null);
      await rejects(r.addMovement(f.movement(i.id, { idempotencyKey: 'k-contract-1' })), /UNIQUE/i);
      assert.deepEqual(await r.ingredientDependencies(i.id), { purchaseLines: 0, movements: 2 });
      await rejects(r.deleteIngredient(i.id), /FOREIGN KEY/i);
      await rejects(r.addMovement(f.movement(f.uuid())), /FOREIGN KEY/i);
      if (caps.dbChecks) await rejects(r.addMovement(f.movement(i.id, { type: 'robo' as never })), /CHECK|constraint/i);
    });

    test('existencias por local: filas separadas, totales exactos y mínimo por local', async () => {
    const i = f.ingredient(); await r.createIngredient(i);
    const primary = await primaryId();
    const otherId = f.uuid();
    await r.createLocation({
      id: otherId, tenantId: DEFAULT_TENANT_ID, name: 'Local contrato stock', address: null,
      isPrimary: false, active: true, createdAt: '2026-03-02T00:00:00.000Z', updatedAt: '2026-03-02T00:00:00.000Z',
    });
    assert.equal(await r.setLocationStock(i.id, null, '1000.5', '2026-03-02T00:00:00.000Z'), true);
    assert.equal(await r.setLocationStock(i.id, otherId, '250.25', '2026-03-02T00:00:00.000Z'), true);
    assert.equal(await r.setLocationMinStock(i.id, null, '100', '2026-03-02T00:00:00.000Z'), true);
    assert.equal(await r.setLocationMinStock(i.id, otherId, '300', '2026-03-02T00:00:00.000Z'), true);
    const ing = await r.getIngredient(i.id);
    assert.equal(ing!.stockBase, '1250.75', 'total exacto = suma de locales');
    assert.equal(ing!.minStockBase, '400', 'mínimo total = suma de mínimos por local');
    assert.equal((await r.getLocationStock(i.id, null))!.locationId, primary);
    assert.equal((await r.getLocationStock(i.id, otherId))!.stockBase, '250.25');
    assert.equal((await r.listLocationStock({ ingredientId: i.id })).length, 2);
    assert.equal((await r.listLocationStock({ locationId: otherId })).filter((x) => x.ingredientId === i.id).length, 1);
    // Local o ingrediente inexistentes en la empresa: false, sin crear nada.
    assert.equal(await r.setLocationStock(i.id, f.uuid(), '1', '2026-03-02T00:00:00.000Z'), false);
    assert.equal(await r.setLocationStock(f.uuid(), otherId, '1', '2026-03-02T00:00:00.000Z'), false);
    assert.equal((await r.getIngredient(i.id))!.stockBase, '1250.75');
    // Borrar el ingrediente borra sus filas de stock (cascada).
    assert.equal(await r.deleteIngredient(i.id), true);
    assert.deepEqual(await r.listLocationStock({ ingredientId: i.id }), []);
  });

  test('compras: líneas, estados, claves únicas y documento duplicado (ignora anuladas)', async () => {
      const s = f.supplier(); const i = f.ingredient();
      await r.createSupplier(s); await r.createIngredient(i);
      const p = f.purchase(s.id, i.id, { documentNumber: 'FAC-001', idempotencyKey: 'pk-1', locationId: await primaryId() });
      await r.createPurchase(p);
      assert.deepEqual(await r.getPurchase(p.id), p);
      assert.equal((await r.findPurchaseByKey('pk-1'))!.id, p.id);
      assert.equal((await r.findPurchaseByDocument(s.id, 'fac-001'))!.id, p.id);
      assert.equal(await r.findPurchaseByDocument(s.id, 'fac-001', p.id), null);
      assert.equal(await r.findPurchaseByDocument(f.supplier().id, 'FAC-001'), null);
      await rejects(r.createPurchase(f.purchase(s.id, i.id, { idempotencyKey: 'pk-1' })), /UNIQUE/i);
      await rejects(r.createPurchase(f.purchase(s.id, i.id, { documentNumber: 'FAC-001' })), /UNIQUE/i);
      const received = { ...p, status: 'received' as const, receivedAt: '2026-03-02T09:00:00.000Z', updatedAt: '2026-03-02T09:00:00.000Z' };
      assert.equal(await r.updatePurchase(received), true);
      assert.deepEqual(await r.getPurchase(p.id), received);
      const voided = { ...received, status: 'voided' as const, voidedAt: '2026-03-03T09:00:00.000Z', voidReason: 'error', updatedAt: '2026-03-03T09:00:00.000Z' };
      await r.updatePurchase(voided);
      assert.equal(await r.findPurchaseByDocument(s.id, 'FAC-001'), null, 'las anuladas no cuentan');
      await r.createPurchase(f.purchase(s.id, i.id, { documentNumber: 'FAC-001' }));
      assert.deepEqual(await r.supplierDependencies(s.id), { ingredients: 0, purchases: 2, deposits: 0 });
      await rejects(r.deleteSupplier(s.id), /FOREIGN KEY/i);
      assert.equal(await r.updatePurchase(f.purchase(s.id, i.id)), false);
      await rejects(r.createPurchase(f.purchase(f.uuid(), i.id)), /FOREIGN KEY/i);
      if (caps.dbChecks) await rejects(r.createPurchase(f.purchase(s.id, i.id, { status: 'otro' as never })), /CHECK|constraint/i);
    });

    test('compras: listado más recientes primero y borrado con sus líneas; movimiento enlazado impide borrar', async () => {
      const s = f.supplier(); const i = f.ingredient();
      await r.createSupplier(s); await r.createIngredient(i);
      const old = f.purchase(s.id, i.id, { date: '2025-01-01' });
      const recent = f.purchase(s.id, i.id, { date: '2025-02-01' });
      await r.createPurchase(old); await r.createPurchase(recent);
      const ids = (await r.listPurchases()).map((x) => x.id).filter((id) => id === old.id || id === recent.id);
      assert.deepEqual(ids, [recent.id, old.id]);
      await r.addMovement(f.movement(i.id, { type: 'purchase_in', purchaseId: old.id }));
      assert.deepEqual((await r.listMovements({ purchaseId: old.id })).length, 1);
      assert.equal((await r.ingredientDependencies(i.id)).movements >= 1, true);
      assert.equal(await r.deletePurchase(recent.id), true);
      assert.equal(await r.getPurchase(recent.id), null);
      assert.equal(await r.deletePurchase(recent.id), false);
    });

    test('finanzas: CRUD, orden por fecha descendente y restricciones', async () => {
      const a = f.finance({ date: '2024-05-01' }); const b = f.finance({ date: '2024-06-01', kind: 'income', paymentMethod: null, net: '0.01', locationId: await primaryId() });
      await r.createFinanceEntry(a); await r.createFinanceEntry(b);
      assert.deepEqual(await r.getFinanceEntry(b.id), b);
      const ids = (await r.listFinanceEntries()).map((x) => x.id).filter((id) => id === a.id || id === b.id);
      assert.deepEqual(ids, [b.id, a.id]);
      assert.equal(await r.updateFinanceEntry({ ...a, net: '999.99', updatedAt: '2026-03-02T00:00:00.000Z' }), true);
      assert.equal((await r.getFinanceEntry(a.id))!.net, '999.99');
      assert.equal(await r.updateFinanceEntry(f.finance()), false);
      if (caps.dbChecks) await rejects(r.createFinanceEntry(f.finance({ net: '0' })), /CHECK|constraint/i);
      if (caps.dbChecks) await rejects(r.createFinanceEntry(f.finance({ kind: 'regalo' as never })), /CHECK|constraint/i);
      if (caps.dbChecks) await rejects(r.createFinanceEntry(f.finance({ vatPct: '7' })), /CHECK|constraint/i);
      assert.equal(await r.deleteFinanceEntry(a.id), true);
      assert.equal(await r.deleteFinanceEntry(a.id), false);
    });

    test('locales: principal automático, alta, edición y único principal', async () => {
      const primary = (await r.listLocations()).find((l) => l.isPrimary)!;
      assert.equal(primary.active, true);
      const second = {
        id: f.uuid(), tenantId: DEFAULT_TENANT_ID, name: `Local ${f.uuid().slice(0, 6)}`,
        address: null, provinceCode: null, isPrimary: false, active: true,
        createdAt: '2026-03-01T10:00:00.000Z', updatedAt: '2026-03-01T10:00:00.000Z',
      };
      await r.createLocation(second);
      assert.deepEqual(await r.getLocation(second.id), second);
      assert.equal(await r.updateLocation({ ...second, name: 'Renombrado' }), true);
      assert.equal((await r.getLocation(second.id))!.name, 'Renombrado');
      await rejects(r.createLocation({ ...second, id: f.uuid(), isPrimary: true }), /UNIQUE|unique|constraint/i);
      assert.equal(await r.getLocation(f.uuid()), null);
    });

    test('datos de demostración: detectar y borrar conservando lo que tiene historia', async () => {
      const used = f.ingredient({ isDemo: true }); const free = f.ingredient({ isDemo: true });
      await r.createIngredient(used); await r.createIngredient(free);
      const rec = f.recipe([{ ingredientId: used.id, quantity: '5', unit: 'g' }], { isDemo: true });
      await r.createRecipe(rec);
      assert.equal(await r.hasDemoData(), true);
      await r.addMovement(f.movement(used.id));
      const res = await r.deleteDemoData();
      assert.equal(res.recipes >= 1, true);
      assert.equal(await r.getRecipe(rec.id), null);
      assert.equal(await r.getIngredient(free.id), null);
      assert.notEqual(await r.getIngredient(used.id), null, 'con movimientos se conserva');
    });

    test('transacciones: confirma, deshace ante error, es re-entrante y devuelve el valor', async () => {
      const ok = f.supplier();
      assert.equal(await r.transaction(async () => { await r.createSupplier(ok); return 42; }), 42);
      assert.notEqual(await r.getSupplier(ok.id), null);
      const gone = f.supplier();
      await assert.rejects(r.transaction(async () => { await r.createSupplier(gone); throw new Error('boom'); }), /boom/);
      assert.equal(await r.getSupplier(gone.id), null);
      const outer = f.supplier(); const inner = f.supplier();
      await assert.rejects(r.transaction(async () => {
        await r.createSupplier(outer);
        await r.transaction(async () => { await r.createSupplier(inner); });
        throw new Error('fuera');
      }), /fuera/);
      assert.equal(await r.getSupplier(outer.id), null); assert.equal(await r.getSupplier(inner.id), null);
      // un error de restricción dentro de la transacción deshace lo anterior
      const a = f.supplier(); const dup = f.supplier({ name: a.name.toUpperCase() });
      await rejects(r.transaction(async () => { await r.createSupplier(a); await r.createSupplier(dup); }), /UNIQUE/i);
      assert.equal(await r.getSupplier(a.id), null);
      // la base sigue utilizable tras el fallo
      const later = f.supplier(); await r.createSupplier(later);
      assert.notEqual(await r.getSupplier(later.id), null);
    });

    test('transacciones: las de nivel superior se ejecutan de una en una (sin entrelazarse)', { skip: caps.serialTx ? false : 'Memoria: un solo usuario' }, async () => {
      const i = f.ingredient({ stockBase: '0' }); await r.createIngredient(i);
      const bump = () => r.transaction(async () => {
        const cur = Number((await r.getIngredient(i.id))!.stockBase);
        await new Promise((res) => setImmediate(res));
        await r.setIngredientStock(i.id, String(cur + 1), '2026-03-02T00:00:00.000Z');
      });
      await Promise.all(Array.from({ length: 12 }, bump));
      assert.equal((await r.getIngredient(i.id))!.stockBase, '12', 'ninguna actualización se pierde');
    });

    test('precisión: importes y cantidades con 12 decimales viajan sin perder ni añadir dígitos', async () => {
      const i = f.ingredient({ purchasePrice: '0.123456789012', purchaseQuantity: '1234567890.123456789012', wastePct: '12.345678901234', stockBase: '-0.000000000001', minStockBase: '99999999999999.5' });
      await r.createIngredient(i);
      const got = (await r.getIngredient(i.id))!;
      for (const k of ['purchasePrice', 'purchaseQuantity', 'wastePct', 'stockBase', 'minStockBase'] as const) {
        const expected = k === 'wastePct' ? '12.345678901234' : i[k];
        assert.equal(got[k], expected, k);
      }
      const e = f.finance({ net: '12345678901.12', vatPct: '21' });
      await r.createFinanceEntry(e);
      assert.equal((await r.getFinanceEntry(e.id))!.net, '12345678901.12');
      const padded = f.ingredient({ purchasePrice: '2.50' }); await r.createIngredient(padded);
      assert.equal((await r.getIngredient(padded.id))!.purchasePrice, '2.50', 'no se normaliza ni se rellena con ceros');
    });

    test('texto: acentos, comillas, saltos de línea y unicode se conservan; las cadenas no se interpretan como SQL', async () => {
      const nasty = "Ñandú 'x'; DROP TABLE ingredients;-- \"q\"\n\\ % _ 日本語 🍅";
      const i = f.ingredient({ name: nasty }); await r.createIngredient(i);
      assert.equal((await r.getIngredient(i.id))!.name, nasty);
      assert.equal((await r.listIngredients()).some((x) => x.id === i.id), true);
      const s = f.supplier({ notes: nasty }); await r.createSupplier(s);
      assert.equal((await r.getSupplier(s.id))!.notes, nasty);
      assert.equal((await r.findSupplierByName(s.name))!.id, s.id);
    });

    test('fechas: las marcas de tiempo vuelven idénticas (UTC, milisegundos)', async () => {
      const i = f.ingredient({ createdAt: '2026-12-31T23:59:59.999Z', updatedAt: '2026-01-01T00:00:00.001Z', priceUpdatedAt: '2026-07-01T12:00:00.000Z' });
      await r.createIngredient(i);
      const g = (await r.getIngredient(i.id))!;
      assert.deepEqual([g.createdAt, g.updatedAt, g.priceUpdatedAt], [i.createdAt, i.updatedAt, i.priceUpdatedAt]);
    });

    test('usuarios: CRUD, correo único sin distinguir mayúsculas, recuento de propietarios activos', async () => {
      const before = await r.countUsers(); const owners = await r.countActiveOwners();
      const u = f.user({ email: 'Ana@Example.com' }); await r.createUser(u);
      assert.equal(await r.countUsers(), before + 1);
      assert.deepEqual(await r.getUser(u.id), u);
      assert.equal((await r.findUserByEmail('ana@example.COM'))!.id, u.id);
      assert.equal(await r.findUserByEmail('otro@example.com'), null);
      await rejects(r.createUser(f.user({ email: 'ANA@example.com' })), /UNIQUE/i);
      if (caps.dbChecks) await rejects(r.createUser(f.user({ role: 'dios' as never })), /CHECK|constraint/i);
      assert.equal(await r.countActiveOwners(), owners + 1);
      assert.equal(await r.updateUser({ ...u, active: false, lastLoginAt: '2026-03-02T00:00:00.000Z', name: 'Ana B' }), true);
      assert.equal(await r.countActiveOwners(), owners);
      const g = (await r.getUser(u.id))!;
      assert.deepEqual([g.active, g.lastLoginAt, g.name], [false, '2026-03-02T00:00:00.000Z', 'Ana B']);
      assert.equal(await r.updateUser(f.user()), false);
      assert.equal((await r.listUsers()).some((x) => x.id === u.id), true);
    });

    test('sesiones: crear, renovar, borrar una, todas salvo una, y caducadas', async () => {
      const u = f.user(); await r.createUser(u);
      const s1 = f.session(u.id); const s2 = f.session(u.id); const s3 = f.session(u.id, { expiresAt: '2026-01-01T00:00:00.000Z' });
      for (const s of [s1, s2, s3]) await r.createSession(s);
      assert.deepEqual(await r.getSession(s1.id), s1);
      assert.equal(await r.getSession('nada'), null);
      await rejects(r.createSession(f.session(f.uuid())), /FOREIGN KEY/i);
      await r.touchSession(s1.id, '2026-03-05T00:00:00.000Z', '2026-04-05T00:00:00.000Z');
      assert.deepEqual([(await r.getSession(s1.id))!.lastSeenAt, (await r.getSession(s1.id))!.expiresAt], ['2026-03-05T00:00:00.000Z', '2026-04-05T00:00:00.000Z']);
      await r.deleteExpiredSessions('2026-03-02T00:00:00.000Z');
      assert.equal(await r.getSession(s3.id), null); assert.notEqual(await r.getSession(s2.id), null);
      await r.deleteUserSessions(u.id, s1.id);
      assert.equal(await r.getSession(s2.id), null); assert.notEqual(await r.getSession(s1.id), null);
      await r.deleteSession(s1.id);
      assert.equal(await r.getSession(s1.id), null);
      const s4 = f.session(u.id); await r.createSession(s4);
      await r.deleteUserSessions(u.id);
      assert.equal(await r.getSession(s4.id), null);
    });

    test('tokens de auth y eventos de límite (S3): un solo uso, invalidación y recuento', async () => {
      const u = f.user(); await r.createUser(u, { skipMembership: true });
      const t1 = f.authToken(u.id); const t2 = f.authToken(u.id);
      const reset = f.authToken(u.id, { purpose: 'password_reset' });
      for (const t of [t1, t2, reset]) await r.createAuthToken(t);
      assert.deepEqual(await r.getAuthTokenByHash(t1.tokenHash), t1);
      assert.equal(await r.getAuthTokenByHash('nada'), null);
      await rejects(r.createAuthToken(f.authToken(u.id, { tokenHash: t1.tokenHash })), /UNIQUE/i);
      await rejects(r.createAuthToken(f.authToken(f.uuid())), /FOREIGN KEY/i);
      // Consumir es atómico y de un solo uso.
      assert.equal(await r.consumeAuthToken(t1.id, '2026-03-01T11:00:00.000Z'), true);
      assert.equal(await r.consumeAuthToken(t1.id, '2026-03-01T12:00:00.000Z'), false);
      // Invalidar los de un propósito no toca los demás ni los ya usados.
      await r.invalidateAuthTokens(u.id, 'verify_email', '2026-03-01T13:00:00.000Z');
      assert.equal((await r.getAuthTokenByHash(t2.tokenHash))!.usedAt, '2026-03-01T13:00:00.000Z');
      assert.equal((await r.getAuthTokenByHash(t1.tokenHash))!.usedAt, '2026-03-01T11:00:00.000Z');
      assert.equal((await r.getAuthTokenByHash(reset.tokenHash))!.usedAt, null);
      // Eventos: recuento por ventana, limpieza por antigüedad y por clave.
      const key = `contract-${f.uuid()}`;
      await r.recordAuthEvent(key, '2026-03-01T10:00:00.000Z');
      await r.recordAuthEvent(key, '2026-03-01T10:05:00.000Z');
      await r.recordAuthEvent(key, '2026-03-01T10:10:00.000Z');
      assert.equal(await r.countAuthEvents(key, '2026-03-01T09:00:00.000Z'), 3);
      assert.equal(await r.countAuthEvents(key, '2026-03-01T10:06:00.000Z'), 1);
      await r.pruneAuthEvents('2026-03-01T10:05:00.000Z');
      assert.equal(await r.countAuthEvents(key, '2026-03-01T09:00:00.000Z'), 1);
      await r.clearAuthEvents(key);
      assert.equal(await r.countAuthEvents(key, '2026-03-01T09:00:00.000Z'), 0);
      // Sesiones del usuario.
      const s1 = f.session(u.id); await r.createSession(s1);
      assert.deepEqual((await r.listUserSessions(u.id)).map((x) => x.id), [s1.id]);
      assert.deepEqual(await r.listUserSessions(f.uuid()), []);
    });

    test('ajustes: alta, actualización parcial y valores con caracteres especiales', async () => {
      await r.setSettings({ 'contract.a': '1', 'contract.b': "x'y" }, '2026-03-01T00:00:00.000Z');
      await r.setSettings({ 'contract.a': '2' }, '2026-03-02T00:00:00.000Z');
      await r.setSettings({}, '2026-03-02T00:00:00.000Z');
      const s = await r.getSettings();
      assert.equal(s['contract.a'], '2'); assert.equal(s['contract.b'], "x'y");
    });

    test('auditoría: ids crecientes, más recientes primero, filtros y paginación', async () => {
      const mk = (action: string, userId: string | null, detail: string) => ({ at: '2026-03-01T10:00:00.000Z', userId, userName: 'Ana', action, entity: null, entityId: null, detail });
      const uid = f.uuid();
      await r.addAudit(mk('Alta', uid, 'primero')); await r.addAudit(mk('Baja', null, '100% real_1')); await r.addAudit(mk('Alta', uid, 'tercero'));
      const all = await r.listAudit({ limit: 100 });
      assert.equal(all.length >= 3, true);
      for (let k = 1; k < all.length; k++) assert.ok(all[k - 1]!.id > all[k]!.id);
      assert.equal(typeof all[0]!.id, 'number');
      assert.deepEqual((await r.listAudit({ limit: 100, userId: uid })).map((e) => e.detail), ['tercero', 'primero']);
      assert.deepEqual((await r.listAudit({ limit: 100, q: '100% real_' })).map((e) => e.detail), ['100% real_1'], 'los comodines se tratan como texto');
      assert.equal((await r.listAudit({ limit: 100, q: 'PRIMERO' })).length, 1);
      const page = await r.listAudit({ limit: 1, beforeId: all[0]!.id });
      assert.equal(page[0]!.id, all[1]!.id);
      assert.equal((await r.listAudit({ limit: 2 })).length, 2);
    });

    test('esquema: la versión es un entero positivo', () => {
      assert.ok(Number.isInteger(r.schemaVersion()) && r.schemaVersion() >= 1);
    });

    test('persistencia tras reconectar (solo almacenamiento duradero)', { skip: caps.durable ? false : 'almacenamiento no duradero' }, async () => {
      const s = f.supplier(); const i = f.ingredient({ supplierId: s.id, purchasePrice: '3.10' });
      const rec = f.recipe([{ ingredientId: i.id, quantity: '7', unit: 'g' }]);
      await r.createSupplier(s); await r.createIngredient(i); await r.createRecipe(rec);
      await r.setSettings({ 'contract.persist': 'si' }, '2026-03-01T00:00:00.000Z');
      await assert.rejects(r.transaction(async () => { await r.deleteRecipe(rec.id); throw new Error('x'); }));
      r = await h.reopen!();
      h.repo = r;
      assert.deepEqual(await r.getIngredient(i.id), i);
      assert.deepEqual(await r.getRecipe(rec.id), rec);
      assert.deepEqual(await r.getSupplier(s.id), s);
      assert.equal((await r.getSettings())['contract.persist'], 'si');
    });
  });
}
