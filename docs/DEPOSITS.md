# Fianzas (depósitos/garantías)

Registro por empresa de las fianzas que un local tiene entregadas: alquiler
del local, proveedor, suministro u otro concepto, con contraparte, importe,
fecha de entrega, vencimiento/devolución prevista opcional y notas.

## Contraparte: proveedor vinculado o texto libre

Una fianza puede vincularse opcionalmente a un proveedor del catálogo de la
empresa (`supplier_id`), elegido en el alta/edición en Finanzas → Fianzas.
El texto libre de contraparte se mantiene para alquiler, suministros y
otros, para las fianzas anteriores a este vínculo y como detalle adicional
si ya hay proveedor vinculado. En el panel manda el proveedor vinculado
(con aviso si está inactivo); sin vínculo se muestra el texto libre. El
panel se puede filtrar por proveedor (o «sin proveedor vinculado»); los
totales mostrados son los del filtro.

- Un proveedor de otra empresa se rechaza al guardar (el catálogo va
  acotado por empresa y en PostgreSQL la FK es compuesta
  `(tenant_id, supplier_id)`).
- Vincular a un proveedor inactivo nuevo no se permite. Si un proveedor
  vinculado se desactiva después, el vínculo se conserva y la fianza se
  sigue viendo y editando con él.
- Un proveedor con fianzas vinculadas (activas o cerradas) no se puede
  borrar: se bloquea con aviso para no perder la fianza ni su historial
  (`ON DELETE RESTRICT`, como compras e ingredientes). Para borrarlo hay
  que desvincular antes las fianzas (quedan en texto libre) o dejarlo
  inactivo.
- La exportación RGPD de la empresa incluye `supplierId` en cada fianza
  (null en las de solo texto libre, también en el CSV) y el proveedor en su
  sección.

## Regla financiera

Una fianza **no es gasto ni ingreso**: es dinero inmovilizado y recuperable.
Por eso vive en su propia tabla (`deposits`) y nunca entra en
`finance_entries`, en el resultado mensual ni en el Food Cost. En Finanzas →
Fianzas se ve como total inmovilizado activo, próximas a vencer (30 días),
vencidas sin resolver e historial de devoluciones.

Al cerrar una fianza se registra cuánto se devolvió y cuándo:

- Devuelto todo → **Devuelta**.
- Devuelto parte → **Devuelta parcial** (o **Retenida / perdida** si se marca
  así expresamente).
- Devuelto nada → **Retenida / perdida**.

La parte no devuelta queda como **ajuste explícito y trazable**
(`retained_amount` + evento de cierre con nota en `events_json`), sin crear
ningún apunte: si el negocio quiere reflejarla como gasto, lo apunta él en
Movimientos. Una fianza cerrada se puede reabrir (el ajuste se deshace y el
historial conserva el evento); mientras está cerrada no se le cambia el
importe.

Importes en decimales exactos (texto en SQLite, `NUMERIC` en PostgreSQL,
redondeo a céntimos al registrar como el resto de Finanzas); nunca float.
La base de datos rechaza cierres incoherentes (devuelto + retenido ≠
entregado).

## Avisos

Las notificaciones de S5 avisan de fianzas activas que vencen en 30 días
(`warn`) o ya vencidas sin resolver (`bad`), solo de hechos reales y sin
duplicados (`dedupeKey` por fianza y fecha de vencimiento). Enlazan a
`#/finance/deposits`.

## Planes y permisos

- Entitlement `deposits`: incluido y disponible en **Profesional y Grupo**,
  no en Esencial. Criterio: las fianzas se prometieron en Profesional desde
  la división de planes aprobada el 15 dic 2026; sin bloqueo duro nuevo,
  como el resto de módulos.
- Permisos: `business:write` (owner/admin/manager) registra, edita, cierra,
  reabre y elimina; employee solo consulta.

## Persistencia

- PostgreSQL: migración `0011_deposits.sql` (`tenant_id` + RLS + FORCE) y
  `0015_fianzas_proveedor.sql` (`supplier_id` con FK compuesta
  `(tenant_id, supplier_id)` → `suppliers(tenant_id, id)`,
  `ON DELETE RESTRICT`; RLS/FORCE intactos).
- SQLite: esquema v17 (v13 fianzas, v14 multilocal, v17 `supplier_id`;
  aislamiento por `tenant_id` en consultas y validación de empresa en el
  servicio).
- Demo: memoria por empresa, datos solo en la pestaña (FK emulada: el
  proveedor vinculado debe ser de la empresa y no se borra con fianzas).
- La importación SQLite → PostgreSQL incluye `deposits` con su vínculo.

API: `GET/POST /api/deposits` (GET admite `?locationId=` y `?supplierId=`,
con `supplierId=none` para sin vínculo), `PUT/DELETE /api/deposits/:id`,
`POST /api/deposits/:id/close`, `POST /api/deposits/:id/reopen`. La vista
incluye `supplierId`, `supplierName` y `supplierActive`.

Pruebas: `tests/deposits.test.ts`, `tests/fianzas-proveedor.test.ts`,
`tests/export-rgpd.test.ts` (vínculo en JSON/CSV) y
`tests/deposits.postgres.test.ts` (PostgreSQL real en CI).
