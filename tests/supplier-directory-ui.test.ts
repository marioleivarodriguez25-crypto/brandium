import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  markSupplierDirectoryEntryAdded,
  visibleDirectoryBlocks,
  type SupplierDirectoryAddedState,
} from '../src/shared/supplierDirectory.ts';

/**
 * Regresión de la vista Descubrir (PR #34), detectada al empaquetar la beta:
 * 1. Se pintaban textos «null»: `Element.append(null)` convierte el null en
 *    texto visible, a diferencia del helper `h()`, que lo descarta. Los
 *    bloques condicionales vacíos deben filtrarse antes del append.
 * 2. Añadir desde la ficha de detalle no marcaba la tarjeta como
 *    «Añadido ✓»: el detalle es otro objeto que el de la lista y solo se
 *    marcaba el detalle.
 */

test('Descubrir: los bloques condicionales vacíos no llegan al append (sin textos «null»)', () => {
  // Estado típico al abrir Descubrir: rol con permiso (sin aviso de solo
  // lectura), provincia ya guardada (sin aviso) y sin propuestas propias.
  const intro = { block: 'intro' };
  const toolbar = { block: 'toolbar' };
  const results = { block: 'results' };
  const notice = { block: 'notice' };
  const blocks = visibleDirectoryBlocks([
    intro,
    null, // aviso de solo lectura, ausente con permiso de escritura
    toolbar,
    null, // aviso de provincia, ausente si ya está guardada
    results,
    null, // «Tus propuestas», ausente sin propuestas
    notice,
  ]);
  assert.deepEqual(blocks, [intro, toolbar, results, notice]);
});

test('Descubrir: visibleDirectoryBlocks conserva los bloques presentes y descarta undefined/false', () => {
  const a = { block: 'a' };
  assert.deepEqual(visibleDirectoryBlocks([undefined, a, false]), [a]);
  assert.deepEqual(visibleDirectoryBlocks([null, undefined, false]), []);
});

test('Descubrir: añadir desde la ficha marca también la tarjeta de la lista («Añadido ✓»)', () => {
  // La tarjeta vive en `entries`; la ficha de detalle llega de la API como
  // un objeto distinto con el mismo id.
  const card: SupplierDirectoryAddedState = { id: 'dir-1', alreadyAdded: false };
  const other: SupplierDirectoryAddedState = { id: 'dir-2', alreadyAdded: false };
  const detail: SupplierDirectoryAddedState = { id: 'dir-1', alreadyAdded: false };

  markSupplierDirectoryEntryAdded([card, other], detail, 'sup-1');

  assert.equal(detail.alreadyAdded, true);
  assert.equal(card.alreadyAdded, true, 'la tarjeta repintada debe mostrar «Añadido ✓»');
  assert.equal(card.addedSupplierId, 'sup-1');
  assert.equal(other.alreadyAdded, false, 'no se marcan fichas de otros proveedores');
});

test('Descubrir: añadir desde la propia tarjeta sigue marcándola (mismo objeto)', () => {
  const card: SupplierDirectoryAddedState = { id: 'dir-1', alreadyAdded: false };
  markSupplierDirectoryEntryAdded([card], card, 'sup-1');
  assert.equal(card.alreadyAdded, true);
  assert.equal(card.addedSupplierId, 'sup-1');
});
