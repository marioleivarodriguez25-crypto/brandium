-- Brandium · migración 0015 · Contraparte de fianzas vinculada a proveedores.
--
--  · deposits.supplier_id: proveedor del catálogo de la empresa vinculado a
--    la fianza (opcional). NULL = solo texto libre en counterparty
--    (alquiler, suministros, otros y fianzas anteriores a esta migración,
--    que quedan como estaban).
--  · FK compuesta (tenant_id, supplier_id) -> suppliers(tenant_id, id):
--    una fianza nunca puede apuntar al proveedor de otra empresa.
--    ON DELETE RESTRICT como ingredientes y compras: un proveedor con
--    fianzas vinculadas no se borra (se desactiva, y el vínculo y el
--    historial de la fianza se conservan; para borrarlo hay que
--    desvincular antes las fianzas).
--  · RLS activada y FORZADA ya existe en deposits (0011) y no se toca:
--    las políticas por tenant cubren también la columna nueva.

ALTER TABLE deposits ADD COLUMN supplier_id UUID;
ALTER TABLE deposits
  ADD CONSTRAINT deposits_supplier_tenant_fkey
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers(tenant_id, id) ON DELETE RESTRICT;
CREATE INDEX idx_deposits_tenant_supplier
  ON deposits (tenant_id, supplier_id);

COMMENT ON COLUMN deposits.supplier_id IS
  'Proveedor del catálogo vinculado a la fianza; NULL = solo contraparte en texto libre.';
