import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { DepositsService } from '../src/services/depositsService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';

/**
 * Contraparte de fianzas vinculada a proveedores: vínculo opcional al
 * catálogo de la empresa, texto libre intacto para alquiler/suministros y
 * fianzas antiguas, proveedor de otra empresa rechazado, desactivar conserva
 * el vínculo y borrar con fianzas vinculadas está bloqueado (RESTRICT).
 */

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? '')}`);
  return r.value;
}

const owner: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'owner' };
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(owner, fn);
const NOW = new Date('2026-12-21T08:00:00.000Z');

function setup() {
  const repo = new SqliteRepository(':memory:');
  const now = () => NOW;
  const deposits = new DepositsService({ store: repo, locations: repo, suppliers: repo, now });
  const purchasing = new PurchasingService({ repo, now });
  return { repo, deposits, purchasing };
}

const base = {
  concept: 'supplier', counterparty: '', amount: '600.25',
  deliveredAt: '2026-06-01', dueAt: '2027-01-10', notes: '',
};

test('vincular, mostrar, filtrar por proveedor y desvincular a texto libre', async () => {
  const c = setup();
  await asOwner(async () => {
    const sup = must(await c.purchasing.createSupplier({ name: 'Pescados del Mar' }));
    const otro = must(await c.purchasing.createSupplier({ name: 'Frutas Pepe' }));

    const linked = must(await c.deposits.create(owner, { ...base, supplierId: sup.id }));
    assert.equal(linked.supplierId, sup.id);
    assert.equal(linked.supplierName, 'Pescados del Mar');
    assert.equal(linked.supplierActive, true);
    assert.equal(linked.counterparty, '');

    // Antigua / alquiler: solo texto libre, sin vínculo.
    const rent = must(await c.deposits.create(owner, {
      ...base, concept: 'rent', counterparty: 'Arrendador', amount: '1800.10',
    }));
    assert.equal(rent.supplierId, null);
    assert.equal(rent.supplierName, null);

    // Filtro por proveedor: listas y totales del filtro.
    const bySup = await c.deposits.overview(undefined, sup.id);
    assert.equal(bySup.deposits.length, 1);
    assert.equal(bySup.deposits[0]?.id, linked.id);
    assert.equal(bySup.summary.activeTotal, '600.25');
    assert.equal((await c.deposits.overview(undefined, otro.id)).summary.activeCount, 0);
    const unlinked = await c.deposits.overview(undefined, 'none');
    assert.equal(unlinked.deposits.length, 1);
    assert.equal(unlinked.deposits[0]?.id, rent.id);
    assert.equal((await c.deposits.overview()).summary.activeCount, 2);

    // El aviso de vencimiento nombra al proveedor vinculado.
    const alerts = await c.deposits.dueAlerts();
    assert.ok(alerts.some((a) => a.id === linked.id && a.counterparty === 'Pescados del Mar'));

    // Editar manteniendo el vínculo y luego desvincular a texto libre.
    const edited = must(await c.deposits.update(owner, linked.id, {
      ...base, supplierId: sup.id, counterparty: 'Delegación Córdoba', notes: 'Envases',
    }));
    assert.equal(edited.supplierName, 'Pescados del Mar');
    assert.equal(edited.counterparty, 'Delegación Córdoba');
    const unlinkedNow = must(await c.deposits.update(owner, linked.id, {
      ...base, supplierId: null, counterparty: 'Pescados del Mar (texto libre)',
    }));
    assert.equal(unlinkedNow.supplierId, null);
    assert.equal(unlinkedNow.supplierName, null);
    assert.equal((await c.repo.getDeposit(linked.id))?.supplierId, null);
  });
  c.repo.close();
});

test('proveedor de otra empresa o inexistente: rechazado sin crear la fianza', async () => {
  const c = setup();
  const tenantB = randomUUID();
  let supplierB = '';
  await runWithTenant({ tenantId: tenantB, userId: null, role: 'owner' }, async () => {
    supplierB = must(await c.purchasing.createSupplier({ name: 'Proveedor de B' })).id;
  });
  await asOwner(async () => {
    for (const supplierId of [supplierB, randomUUID(), 42]) {
      const r = await c.deposits.create(owner, { ...base, supplierId });
      assert.ok(!r.ok && r.status === 400, JSON.stringify(supplierId));
      assert.ok(!r.ok && r.errors?.supplierId, 'error de campo supplierId');
    }
    assert.equal((await c.deposits.overview()).summary.activeCount, 0, 'nada creado');
    // Tampoco al editar una fianza existente.
    const d = must(await c.deposits.create(owner, { ...base, counterparty: 'Texto libre' }));
    const bad = await c.deposits.update(owner, d.id, { ...base, supplierId: supplierB });
    assert.ok(!bad.ok && bad.status === 400 && bad.errors?.supplierId);
    assert.equal((await c.repo.getDeposit(d.id))?.supplierId, null);
  });
  c.repo.close();
});

test('desactivar conserva el vínculo; borrar con fianzas vinculadas, bloqueado', async () => {
  const c = setup();
  await asOwner(async () => {
    const sup = must(await c.purchasing.createSupplier({ name: 'Bebidas Sur' }));
    const d = must(await c.deposits.create(owner, { ...base, supplierId: sup.id }));

    // Desactivar: la fianza y su historial siguen, con el vínculo visible.
    must(await c.purchasing.updateSupplier(sup.id, { name: 'Bebidas Sur', active: false }));
    const after = (await c.deposits.overview()).deposits[0]!;
    assert.equal(after.supplierId, sup.id);
    assert.equal(after.supplierName, 'Bebidas Sur');
    assert.equal(after.supplierActive, false);
    assert.equal(after.events.length, 1);

    // Editar la fianza conservando el vínculo inactivo sí se puede;
    // vincular de nuevo a un inactivo, no.
    const edited = must(await c.deposits.update(owner, d.id, {
      ...base, supplierId: sup.id, notes: 'Revisada',
    }));
    assert.equal(edited.supplierActive, false);
    const relink = await c.deposits.create(owner, { ...base, supplierId: sup.id });
    assert.ok(!relink.ok && relink.status === 400 && relink.errors?.supplierId);

    // Borrar el proveedor con la fianza vinculada: 409 y nada se pierde.
    assert.deepEqual(await c.repo.supplierDependencies(sup.id),
      { ingredients: 0, purchases: 0, deposits: 1 });
    const del = await c.purchasing.deleteSupplier(sup.id);
    assert.ok(!del.ok && del.status === 409 && /fianza/.test(del.error));
    assert.ok(await c.repo.getSupplier(sup.id));
    assert.equal((await c.repo.getDeposit(d.id))?.supplierId, sup.id);

    // Cerrar la fianza tampoco libera el borrado: el historial manda.
    must(await c.deposits.close(owner, d.id, { returnedAmount: '600.25', returnedAt: '2026-12-21' }));
    const delClosed = await c.purchasing.deleteSupplier(sup.id);
    assert.ok(!delClosed.ok && delClosed.status === 409);

    // Desvincular (texto libre) sí permite borrar el proveedor.
    must(await c.deposits.update(owner, d.id, {
      ...base, supplierId: null, counterparty: 'Bebidas Sur',
    }));
    must(await c.purchasing.deleteSupplier(sup.id));
    assert.equal(await c.repo.getSupplier(sup.id), null);
    const history = (await c.deposits.overview()).history;
    assert.equal(history.length, 1, 'la fianza cerrada sigue en el historial');
    assert.equal(history[0]?.counterparty, 'Bebidas Sur');
  });
  c.repo.close();
});

test('migración SQLite v16→v17: fianzas existentes quedan en texto libre', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-deposits-sup-'));
  const path = join(dir, 'v16.db');
  try {
    const repo = new SqliteRepository(path);
    await asOwner(async () => {
      const deposits = new DepositsService({ store: repo, locations: repo, suppliers: repo, now: () => NOW });
      must(await deposits.create(owner, {
        concept: 'rent', counterparty: 'Arrendador', amount: '1800.10',
        deliveredAt: '2026-01-15', dueAt: null, notes: '',
      }));
    });
    repo.close();
    // Se simula una base v16: fuera la columna nueva y user_version=16.
    const raw = new DatabaseSync(path);
    raw.exec('DROP INDEX IF EXISTS idx_deposits_tenant_supplier');
    raw.exec('ALTER TABLE deposits DROP COLUMN supplier_id');
    raw.exec('PRAGMA user_version = 16');
    raw.close();

    const upgraded = new SqliteRepository(path);
    assert.equal(upgraded.schemaVersion(), 19);
    assert.equal(SCHEMA_VERSION, 19);
    await asOwner(async () => {
      const deposits = new DepositsService({
        store: upgraded, locations: upgraded, suppliers: upgraded, now: () => NOW,
      });
      const purchasing = new PurchasingService({ repo: upgraded, now: () => NOW });
      const overview = await deposits.overview();
      assert.equal(overview.deposits.length, 1);
      assert.equal(overview.deposits[0]?.supplierId, null, 'existente = texto libre');
      assert.equal(overview.deposits[0]?.counterparty, 'Arrendador');
      // Y ya se puede vincular tras migrar.
      const sup = must(await purchasing.createSupplier({ name: 'Nuevo Proveedor' }));
      const linked = must(await deposits.create(owner, { ...base, supplierId: sup.id }));
      assert.equal(linked.supplierName, 'Nuevo Proveedor');
    });
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
