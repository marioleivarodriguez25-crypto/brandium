# Multilocal — varios locales por empresa

Estado: implementado (backend, migraciones, comparativa y UI). El plan Grupo
sigue en lista de espera: no se vende hasta que Mario active
`BILLING_GRUPO_PURCHASABLE=1`. Multilocal existe como funcionalidad, pero eso
no lo convierte en contratable por sí solo.

## Diseño

- **Entidad `locations`** por empresa (`tenant_id`): `id`, `name` (1–120),
  `address` opcional (≤240), `is_primary`, `active` y marcas de tiempo.
  Exactamente un local principal por empresa y el principal siempre está
  activo (índice parcial único + CHECK en PostgreSQL; índice parcial único
  en SQLite; emulado en la demo en memoria).
- **Local principal automático**: cada empresa existente lo recibe en la
  migración (PostgreSQL `0012_multilocal.sql`, SQLite v14) con el nombre de
  la empresa; una empresa nueva lo obtiene al crearse y, si faltara, el
  servicio lo crea de forma perezosa (`ensurePrimaryLocation`).
- **`location_id`** en las tablas operativas: `sales_records`, `purchases`,
  `inventory_movements`, `finance_entries` y `deposits`. El histórico se
  asigna al principal en la migración. Ingredientes, recetas y proveedores
  siguen compartidos entre locales (sin `location_id`).
- En PostgreSQL `location_id` es `NOT NULL` con FK compuesta
  `(tenant_id, location_id) → locations(tenant_id, id)`: un registro nunca
  puede apuntar al local de otra empresa, y `locations` tiene RLS activada
  y FORZADA como el resto. En SQLite la columna queda nullable por la
  limitación de `ALTER TABLE` sin reconstruir la tabla; el repositorio
  asigna el principal al insertar y la comparativa trata un nulo como
  principal. La demo en memoria emula la FK y el principal único.

## Reglas de asignación

- `locationId` es **opcional** en todas las APIs existentes: sin él (o
  nulo/vacío) el registro va al local principal. Nada se rompe para quien
  no lo envía.
- Si se envía, se valida contra la empresa activa: local inexistente, de
  otra empresa o desactivado → error 400, sin asignar nada.
- Editar sin `locationId` conserva el local del registro. Editar un
  registro de un local ya desactivado puede conservar ese local, pero no
  se pueden asignar registros nuevos a un local desactivado.
- Una compra recibida no puede cambiar de local (misma regla que bloquea
  cambiar líneas/proveedor/fecha); los movimientos de recepción y
  anulación heredan el local de la compra.
- Importación de ventas (CSV/Excel del TPV): acepta `locationId` de nivel
  superior para todo el fichero; sin él, principal. La Importación
  Inteligente no lleva selector: sus ventas y movimientos van al
  principal por defecto.
- Filtros `?locationId=` opcionales en listados y paneles de ventas,
  compras, inventario/movimientos, finanzas y fianzas. Sin filtro = todos
  los locales.

## Gestión y permisos

- API: `GET/POST /api/locations`, `PATCH /api/locations/:id` (alias `PUT`)
  y `GET /api/locations/comparison?from&to`.
- Leer locales y comparativa: `business:read` (todos los roles).
  Crear/editar/desactivar/reactivar/hacer principal: `settings:write`
  (propietario/administrador). Las mutaciones quedan auditadas como
  «local».
- No se puede desactivar el principal ni dejar la empresa con 0 locales
  activos. Hacer principal a otro local degrada el anterior; intentar
  quitar el principal sin sustituto devuelve 409.
- `settings.locationsCount` sigue existiendo como dato informativo del
  onboarding; los locales reales son los de Configuración → Locales.

## Límite por plan

- Entitlements `multiLocation` y `locationComparison`: incluidos y
  disponibles solo en Grupo (99 €/mes sin IVA, hasta 3 locales);
  Esencial (49 €) y Profesional (79 €) no los incluyen.
- El límite solo se aplica con `BILLING_ENFORCE` (mismo patrón que el
  resto de límites): sin enforce no bloquea, para no romper demo/beta.
- **Cuentan los locales activos**: desactivar libera plaza y reactivar
  vuelve a ocuparla. Con enforce, Esencial/Profesional permiten 1 local
  activo y Grupo 3; el exceso devuelve 402 `plan_limit_locations`.
- Grupo sigue sin ser comprable por defecto (`purchasable: false`):
  activarlo con `BILLING_GRUPO_PURCHASABLE=1` es decisión de Mario.

## Existencias por local

- Tabla `ingredient_location_stock`: una fila por (empresa, ingrediente,
  local) con existencias y **mínimo por local** en unidad base, decimales
  exactos (PostgreSQL `0013_stock_por_local.sql` con RLS + FORCE y FK
  compuestas a ingrediente y local; SQLite v15; demo en memoria).
- Migración sin pérdida: las existencias y el mínimo que vivían en el
  ingrediente pasan al local principal. `ingredients.stock_base` y
  `min_stock_base` quedan como totales exactos (suma de locales)
  resincronizados en cada escritura; la fuente por local es la tabla nueva.
- **Criterio de mínimo: por local.** Cada local alerta con su propio
  mínimo; un local sin fila tiene 0 existencias y sin mínimo. Un local
  solo alerta si está «seguido» para ese ingrediente (tiene mínimo,
  existencias o movimientos allí): no se marca agotado en un local donde
  nunca hubo ese ingrediente. Excepción histórica: si no está seguido en
  ningún local, el principal sí avisa (ingrediente recién creado). Los contadores de stock bajo/agotado cuentan
  alertas ingrediente×local.
- Compras recibidas y anulaciones mueven el stock del local de la compra;
  movimientos manuales y mínimo aceptan `locationId` (sin él, principal).
  El negativo se juzga en ese local: stock en otro no lo cubre. El valor
  negativo autorizado vale 0 en su local y no resta el de otros.
- Importación Inteligente (stock inicial): columna «local» opcional por
  fila, por nombre; vacío = principal. El mismo ingrediente puede venir
  en varias filas, una por local; revertir genera el contramovimiento en
  el mismo local.
- API: `GET /api/inventory?locationId=` (sin él, todos con totales y
  desglose por local en cada fila; local desconocido → 400).
  `PUT /api/ingredients/:id/min-stock` acepta `locationId`.
- UI de Inventario: selector de local («Todos los locales» + activos,
  sincronizado con el global), desglose bajo cada cantidad en la vista de
  todos, formulario de movimiento y editor de mínimo con local, e
  historial con columna de local. Panel, notificaciones y Brandium AI
  alertan por ingrediente y local.

## Informes por local

Los 5 informes (costes/rentabilidad, inventario valorado, compras,
ingresos/gastos y resultado mensual) aceptan `?locationId=` en pantalla,
CSV y PDF (`format=csv|pdf`): un local concreto o todos los locales sin
filtro. En la UI el selector de Informes está sincronizado con el global.
El nombre de fichero lleva el local y el periodo cuando hay filtro
(`brandium-purchases-playa-2026-12-01_2026-12-31.csv`).

- **Inventario valorado**: existencias, mínimo, estado y valor de ese local
  (existencias por local); sin filtro, totales con desglose por local.
- **Compras, ingresos/gastos y resultado**: solo lo registrado en ese
  local (un registro sin local cuenta en el principal). Con varios locales
  llevan columna «Local». Los costes comunes **no se reparten**: cuentan
  solo en el local donde se registraron.
- **Costes de platos**: recetas, ingredientes y proveedores son compartidos,
  así que no existe un coste por local que repartir: las cifras son las
  mismas para cualquier local y el informe lo dice en subtítulo y notas.
- Un local desconocido o de otra empresa devuelve 400, nunca un informe
  vacío silencioso. Un local desactivado sí se puede consultar (histórico).
- **Informes programados**: cada programación guarda su local (o todos,
  `location_id` NULL); la generación usa ese filtro y el historial guarda
  id y nombre del local al generar. Si el local se desactiva después, se
  sigue generando su informe histórico. Persistencia: PostgreSQL migración
  `0014_informes_por_local.sql` (FK compuesta `(tenant_id, location_id)`,
  RLS + FORCE ya existentes en 0010), SQLite v16 y demo en memoria.

## Comparativa entre locales

`GET /api/locations/comparison?from=YYYY-MM-DD&to=YYYY-MM-DD` (por defecto,
del día 1 del mes actual a hoy). Por local, solo con datos reales y sin
repartos ni estimaciones inventadas:

- **Ventas** del periodo: registros, bruto, base e IVA con el motor de
  ventas existente. Coste estimado, margen bruto estimado y Food Cost %
  solo sobre ventas con coste enlazado/snapshot; las ventas sin coste se
  cuentan aparte (`uncostedRecords`, `uncostedGross`) con nota, y si no
  hay ninguna con coste los importes son `null`, nunca 0 inventado. El
  margen es bruto estimado, nunca beneficio neto.
- **Compras recibidas** del periodo: número, neto sin IVA y total con IVA
  con el motor de compras existente.
- **Finanzas** del periodo: ingresos, gastos y resultado (ingresos −
  gastos, netos).
- **Fianzas**: activas actuales e importe inmovilizado (foto de hoy, no
  flujo del periodo).
- Incluye locales desactivados y sin datos, con ceros. Registros sin
  local o con local desconocido cuentan en el principal, con nota.

## UI

- Configuración → **Locales**: lista con principal/activo, alta, edición,
  hacer principal, desactivar/reactivar (solo propietario/administrador;
  el resto ve el aviso) y comparativa por periodo con tabla responsive y
  notas.
- **Selector global de local** en la barra lateral cuando hay más de un
  local activo («Todos los locales» + activos), persistente en el
  navegador. Con un local elegido, los listados operativos se filtran y
  los registros nuevos se crean en ese local; editar nunca mueve un
  registro de local. Si el local elegido se desactiva, el selector se
  limpia.

## Límites conocidos

- No hay traspasos entre locales como operación propia: se registra una
  salida en un local y una entrada/ajuste en el otro (queda trazado).
- La Importación Inteligente de ventas sigue yendo al principal (el stock
  inicial sí acepta local por fila).
- La comparativa y los informes por local no reparten costes comunes: cada
  local muestra solo lo registrado en él, y el informe de costes de platos
  es compartido entre locales (dicho en el propio informe).
