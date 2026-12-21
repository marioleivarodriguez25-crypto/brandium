# Fianzas (depósitos/garantías)

Registro por empresa de las fianzas que un local tiene entregadas: alquiler
del local, proveedor, suministro u otro concepto, con contraparte, importe,
fecha de entrega, vencimiento/devolución prevista opcional y notas.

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

- PostgreSQL: migración `0011_deposits.sql` (`tenant_id` + RLS + FORCE).
- SQLite: esquema v14 (aislamiento por `tenant_id` en consultas; v14 añade multilocal).
- Demo: memoria por empresa, datos solo en la pestaña.

API: `GET/POST /api/deposits`, `PUT/DELETE /api/deposits/:id`,
`POST /api/deposits/:id/close`, `POST /api/deposits/:id/reopen`.

Pruebas: `tests/deposits.test.ts` y `tests/deposits.postgres.test.ts`
(PostgreSQL real en CI).
