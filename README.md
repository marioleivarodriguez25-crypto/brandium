# Brandium · Fases 1 a 3 (Kitchen, histórico de costes, inventario y compras)

Calcula el coste real de un plato (ingredientes, mermas, unidades), su Food Cost, margen bruto y precio recomendado, y permite simular precios. Desde la Fase 3 controla existencias, compras y proveedores, y conecta las compras recibidas con los costes de cocina.

## Ejecutar

Requiere Node ≥ 22.18. El servidor no tiene dependencias de ejecución; `npm install` solo instala las de desarrollo (typecheck y demo). Guía completa en `docs/DEVELOPMENT.md`, arquitectura en `docs/ARCHITECTURE.md`, decisiones en `docs/DECISIONS.md` y multi-tenant (S2) en `docs/MULTITENANT.md`.

```bash
npm run build    # compila el motor compartido para el navegador (web/shared)
npm start        # http://127.0.0.1:3000  (BD en data/brandium.db)
npm test         # tests del motor, validación y API
npm run typecheck
```

Variables: `PORT`, `HOST` (por defecto `127.0.0.1`), `DB_PATH` (`:memory:` para pruebas).

## Arquitectura y decisiones

| Capa | Ubicación | Notas |
|---|---|---|
| Motor financiero | `src/shared/engine/` | Funciones puras, sin UI ni BD. Se ejecuta igual en servidor y navegador. |
| Validación | `src/shared/validation.ts` | Misma validación en cliente (feedback) y servidor (autoritativa). |
| Datos | `src/data/` | Interfaz `Repository`; implementación SQLite. Esquema PostgreSQL en `db/schema.postgres.sql`. |
| Servicio | `src/services/` | Casos de uso; calcula las vistas. |
| API / estáticos | `src/server/` | HTTP nativo, CSP estricta, comprobación de origen en escrituras. |
| Interfaz | `web/` | JS modular sin framework; Inter incluida localmente. |

- **Sin dependencias.** Se usa `node:sqlite`, `node:http` y TypeScript con eliminación de tipos. El entorno de desarrollo no permitía instalar paquetes, y para esta fase no hacían falta. **Se eligió así por restricción del entorno, no por convicción**: al pasar a producción conviene migrar a Next.js + PostgreSQL (el esquema y la interfaz `Repository` ya están preparados) y reutilizar `src/shared/` tal cual.
- **Decimales exactos.** `Decimal` usa BigInt escalado a 12 decimales; nunca `float`. Importes en BD como texto decimal (SQLite) o `NUMERIC` (PostgreSQL). Solo se redondea al mostrar.
- **IVA.** Costes y compras sin IVA. El PVP se introduce con IVA y el motor extrae el neto; Food Cost y márgenes se calculan siempre sobre el neto.
- **Conversión de unidades** solo dentro de la misma dimensión (peso, volumen, conteo). No se convierte peso↔volumen porque requeriría la densidad de cada producto.

## Fórmulas (verificadas en `tests/`)

- Cantidad útil = cantidad comprada (en unidad de consumo) × (1 − merma/100)
- Coste de ingrediente = precio de compra ÷ cantidad útil
- Coste de receta = Σ (cantidad × coste unitario); por ración = coste ÷ raciones
- Food Cost % = coste por ración ÷ precio sin IVA × 100
- Margen bruto = precio sin IVA − coste por ración; margen % = margen ÷ precio sin IVA × 100
- Precio recomendado (sin IVA) = coste por ración ÷ Food Cost objetivo; con IVA = × (1 + IVA)
- Markup (no se muestra, solo en tests para contrastar): (precio − coste) ÷ coste

## Fase 2: histórico de costes y alertas de subida

- Cada alta de ingrediente, y cada cambio de **precio, cantidad o unidad de compra**, guarda una foto de sus condiciones (`ingredient_price_history`). Editar nombre, categoría, proveedor o merma no genera registro.
- **Variación (%)** = (coste nuevo − coste anterior) ÷ coste anterior × 100, sobre el coste por unidad *base* (g, ml, ud). Así un cambio de formato (12 € por 5 kg → 24 € por 10 kg) se registra pero no cuenta como subida.
- **Alerta** (Dashboard): última variación ≥ 5 % y registrada en los últimos 30 días (`PRICE_ALERT_MIN_PCT`, `PRICE_ALERT_WINDOW_DAYS` en `kitchenService.ts`). Solo cuenta el último cambio: si después baja, la alerta desaparece.
- **Impacto en recetas:** aumento por ración = coste de la línea ahora × c ÷ (100 + c) ÷ raciones, donde c es la variación en %.
- **Migración:** las bases de datos de la Fase 1 reciben al abrirse un único registro por ingrediente con su precio actual y su fecha de actualización. No se inventa pasado.
- API nueva: `GET /api/ingredients/:id/history`. El Dashboard devuelve `priceAlerts`.

## Fase 3: inventario, compras y proveedores

### Cómo se conectan compras, inventario y Kitchen

```
Compra PENDIENTE ──(editar / borrar / anular libremente: no toca nada)
       │ Recibir (transacción atómica)
       ▼
 Movimiento "entrada por compra" ──► existencias del ingrediente (+)
       │
       └─ ¿precio efectivo distinto del coste actual?
            sí ► nuevo coste del ingrediente (último precio de compra)
                 + registro en ingredient_price_history (source = purchase, purchase_id)
                 + cálculo del impacto en recetas (antes/después), SIN modificar recetas ni PVP
            no ► solo existencias
Compra RECIBIDA ──(Anular)──► movimientos compensatorios (void_reversal) + coste anterior restaurado si nadie lo cambió después
```

- **Criterio de valoración: último precio de compra.** El coste de un ingrediente es el de la compra recibida más reciente *por fecha de compra*. Una factura antigua recibida tarde suma existencias pero **no** pisa un coste más reciente (se avisa en pantalla). Precio efectivo = precio × (1 − descuento), sin IVA, expresado en el formato de compra del ingrediente (p. ej. 2,50 €/kg con formato "5 kg" → 12,50 € por 5 kg).
- **Existencias** en unidad base (g, ml, ud) como decimales exactos; se muestran en la unidad de compra del ingrediente. **Valor** = existencias × precio de compra por unidad base (negativas valen 0).
- **Estado:** *Sin existencias* (≤ 0) · *Stock bajo* (mínimo definido > 0 y existencias ≤ mínimo) · *Stock correcto*.
- **Movimientos** (`inventory_movements`): entrada por compra, salida manual, merma, ajuste (± con motivo), corrección (recuento real; la variación se calcula) y anulación de compra. Es un libro **inmutable** (triggers en BD): una equivocación se corrige con un movimiento nuevo. Guarda existencias antes/después, motivo, compra de origen y, cuando exista autenticación (Fase 8), el usuario (`actor`).
- **Existencias negativas:** bloqueadas (409) salvo autorización explícita **y** explicación, que se guardan en el movimiento.
- **Sin duplicados:** clave de idempotencia por operación (formulario) en movimientos y compras; las entradas/anulaciones derivadas de una compra llevan clave propia (`receive:<compra>:<ingrediente>`) con índice único en BD; recibir dos veces o dos recepciones simultáneas aplican una sola vez; el mismo nº de factura de un proveedor no puede estar dos veces activo.
- **Compras recibidas** solo permiten editar nº de documento y observaciones; para cambiar líneas, precios, fecha o proveedor se **anula** (historial íntegro) y se registra de nuevo. Las compras recibidas y anuladas no se borran; las pendientes sí.
- **Proveedores:** solo el nombre es obligatorio; CIF/NIF opcional y sin validar contra ninguna fuente (no se inventan datos). No se borran si tienen compras o ingredientes; se marcan inactivos. El texto libre "proveedor" de las fases 1-2 se convirtió en proveedores reales con la migración (solo con el nombre que ya existía).
- **Comparador:** coste por kg / l / ud tras descuento y sin IVA (12 € por 5 kg = 2,40 €/kg frente a 26,40 € por 10 kg = 2,64 €/kg). Nunca compara precio de envase. Peso y volumen no se comparan (haría falta la densidad); se avisa. Por ingrediente usa la última compra *recibida* de cada proveedor; el simulador acepta ofertas escritas a mano.
- **Atomicidad:** `repo.transaction()` es re-entrante y serializa las transacciones de nivel superior; recibir/anular/mover stock es todo-o-nada (probado forzando un fallo a mitad de la recepción).

### Migración v1 (SQLite, `PRAGMA user_version`)

Se aplica sola al abrir la base de datos y es idempotente. Antes de tocar una base con datos hace una copia consistente (`VACUUM INTO`) en `<db>.pre-v1-<fecha>.bak`. Añade `suppliers`, `purchases`, `purchase_lines`, `inventory_movements`; columnas `ingredients.supplier_id / stock_base / min_stock_base` e `ingredient_price_history.source / purchase_id`; y enlaza los proveedores escritos a mano (sin distinguir mayúsculas; el nombre de la primera aparición es el canónico). Existencias iniciales: 0 (no se inventa inventario). `db/schema.postgres.sql` incluye el equivalente y se validó en PostgreSQL 16, incluidas las restricciones de integridad.

### API nueva

`GET /api/inventory`, `GET /api/inventory/movements`, `GET|POST /api/ingredients/:id/movements`, `PUT /api/ingredients/:id/min-stock`, `GET|POST /api/suppliers`, `GET|PUT|DELETE /api/suppliers/:id`, `GET|POST /api/purchases` (filtros `supplierId, status, from, to, q, minTotal, maxTotal`), `GET|PUT|DELETE /api/purchases/:id`, `POST /api/purchases/:id/receive`, `POST /api/purchases/:id/void`, `GET /api/ingredients/:id/compare`, `POST /api/compare`. El Dashboard añade `inventory` y `purchasing`.

### Riesgos identificados y cómo se cubren

| Riesgo | Mitigación |
|---|---|
| Perder datos al migrar | Copia previa + migración transaccional + test sobre BD real de la Fase 2 |
| Doble entrada (doble clic, reabrir, concurrencia) | Idempotencia + índices únicos + estado de la compra + serialización de transacciones |
| Stock negativo accidental | 409 sin autorización; CHECK en PostgreSQL |
| Cambiar la unidad de un ingrediente con stock | Bloqueado si cambia el tipo de unidad |
| Borrar historia | FK `RESTRICT`, triggers de inmutabilidad, borrados protegidos |
| Cambiar precios de venta por sorpresa | Nunca se modifican; solo se muestra el impacto y el precio recomendado |

## Fase 4: finanzas

- **Qué es**: registro manual de ingresos y gastos (sin IVA, con IVA y total calculados) y resultado mensual.
- **Materia prima**: no se apunta a mano. Sale de las compras en estado *recibida*, por fecha de compra (pendientes y anuladas no cuentan, y anular una compra recibida cambia el resumen al instante). Es una aproximación del coste de ventas: no corrige la variación de existencias.
- **Resultado** = ingresos − materia prima − gastos. Margen y food cost real = % sobre ingresos (no se calcula, `null`, si el mes no tiene ingresos).
- **Categorías cerradas** (`src/shared/engine/finance.ts`) para que los informes sean comparables; el método de pago es opcional.
- **Migración v2**: tabla `finance_entries` con restricciones en la propia BD; copia de seguridad previa (`.pre-v2-*.bak`) si había datos.
- **API**: `GET /api/finance/summary?month=AAAA-MM&months=6`, `GET|POST /api/finance/entries` (filtros kind, category, from, to, q), `PUT|DELETE /api/finance/entries/:id`.
- **Límites**: sin cobros/pagos pendientes ni previsión, sin conciliación bancaria, sin cálculo de liquidación de IVA, sin `actor` hasta la autenticación (Fase 8).

## Fase 5: informes

- **Cinco informes de solo lectura** (`src/services/reportsService.ts`): costes y rentabilidad de platos, inventario valorado, compras (por periodo), ingresos y gastos (por periodo) y resultado mensual. Cada uno es una tabla con columnas tipadas, así que pantalla, impresión, CSV y PDF usan exactamente los mismos datos. **Por local**: aceptan un local concreto o todos (selector sincronizado con el global); inventario con existencias de ese local, compras/movimientos/resultado solo con lo registrado en él sin repartir costes comunes, y costes de platos compartidos entre locales (dicho en el informe). Ver `docs/MULTILOCAL.md`.
- **CSV para Excel en español**: separador `;`, decimales con coma, BOM UTF-8, CRLF y unidades en la cabecera (`(€)`, `(%)`). Los textos que empiezan por `= + - @` se neutralizan para evitar inyección de fórmulas; los números negativos no.
- **PDF**: documento PDF real sin dependencias (`format=pdf`, mismos datos que pantalla y CSV) y además impresión del navegador con hoja de estilos de impresión. El nombre de fichero lleva local y periodo cuando hay filtro.
- **API**: `GET /api/reports` y `GET /api/reports/{costs|inventory|purchases|movements|result}` con `from`, `to`, `month`, `months`, `locationId` (sin él, todos los locales; desconocido o de otra empresa, 400) y `format=csv|pdf`.
- **Fianzas** (ver `docs/DEPOSITS.md`): depósitos de alquiler/proveedor/suministro como dinero inmovilizado recuperable (no es gasto ni ingreso: no toca el resultado mensual ni el Food Cost), panel en Finanzas con total inmovilizado, próximas a vencer y vencidas, cierre con ajuste explícito trazable, avisos de vencimiento y contraparte vinculable a un proveedor del catálogo o en texto libre, con filtro por proveedor. Incluido en Profesional y Grupo.
- **Informes programados** (ver `docs/SCHEDULED_REPORTS.md`): programación diaria/semanal/mensual por empresa en CSV o PDF real, con local guardado (uno concreto o todos), historial con snapshot descargable que muestra el local y envío por correo solo si hay proveedor configurado (sin él, queda para descargar; no se simula el envío). Incluido en Profesional y Grupo.
- **Límites**: no hay exportación a .xlsx real de estos informes.

## Fase 6: Brandium AI

- **No es un modelo de lenguaje**: es un analista basado en reglas (`src/shared/engine/advisor.ts`, funciones puras y testeadas). No necesita claves ni red, da siempre la misma respuesta con los mismos datos y **nunca modifica nada** (hay una prueba que compara los datos antes y después).
- **Cada cifra declara su origen**: *dato real* (registrado o calculado exactamente), *estimación* (p. ej. materia prima = compras recibidas) o *falta dato*. Cuando algo falta lo dice en vez de inventarlo; por ejemplo, un ingrediente sin movimientos tiene stock *desconocido*, no "agotado".
- **Detecciones**: platos sobre su food cost objetivo, platos sin precio, subidas de coste, stock agotado/bajo/sin registrar, compras pendientes olvidadas (≥7 días), diferencia entre proveedores (≥5 %), pérdidas del último mes completo, food cost real alto (objetivo medio + 5 puntos), caída de ingresos (≥15 %), saltos de gasto por categoría (≥30 % y ≥100 €) y mes en curso negativo (como aviso, porque no ha terminado). Los umbrales están en `THRESHOLDS`.
- **Preguntas**: siete tipos (qué revisar, cómo voy, platos menos rentables, subidas de precio, qué reponer, proveedores, gastos), detectadas por palabras clave sin importar tildes ni mayúsculas. Lo que no entiende lo dice y propone qué preguntar.
- **Simulador** (no guarda nada): cambio de precio de un ingrediente → efecto en el coste y food cost de cada plato y cuáles superarían su objetivo; cambio del PVP de un plato → nuevo food cost y margen. No estima ventas ni beneficio total porque no conoce las unidades vendidas.
- **API**: `GET /api/ai/insights`, `POST /api/ai/ask {question}`, `POST /api/ai/scenario {type: ingredient_price|dish_price, ingredientId|recipeId, changePct}` (variación entre -90 % y 500 %).
- **Límites**: sin memoria de conversación ni lenguaje libre; sin previsión de ventas; las comparaciones entre meses usan solo meses completos.

## Fase 7: configuración, usuarios y copias de seguridad

Esquema v3 (migración automática, con copia previa `*.pre-v3-*.bak`). Desde esta fase **la API exige iniciar sesión**.

- **Primer arranque**: sin usuarios, la aplicación pide crear la cuenta del propietario. Después no se puede repetir.
- **Contraseñas**: Argon2id (m=64 MiB, t=3, p=4) con sal propia; los hashes scrypt heredados verifican y se re-hashean al entrar. Mínimo 10 caracteres. Las respuestas de la API nunca incluyen el hash.
- **Sesiones**: cookie `brandium_session` (HttpOnly, SameSite=Strict, `Secure` siempre en producción). En BD solo se guarda el SHA-256 del token. Caduca a las 12 h sin actividad y a los 7 días como máximo, rota al entrar y al cambiar la contraseña, y se puede cerrar en todos los dispositivos. Cambiar el rol, desactivar o restablecer la contraseña de un usuario cierra sus sesiones. Las mutaciones autenticadas exigen CSRF (`brandium_csrf` + `x-csrf-token`).
- **Intentos de acceso**: 5 fallos por correo+IP (o 20 por IP) bloquean 15 minutos, con contador persistente en BD. El mensaje de error es el mismo exista o no la cuenta.
- **Registro y recuperación (S3)**: registro público creando empresa propia o con código de invitación (rol invitado), verificación de correo (24 h) y recuperación de contraseña (1 h) con tokens de un solo uso. Correo con Resend o Postmark por variables de entorno; sin proveedor en producción el envío falla de forma explícita. Detalle en `docs/AUTH.md`.
- **Verificación en dos pasos (2FA TOTP)**: voluntaria por usuario desde Mi cuenta (app de autenticación, código de 6 dígitos o código de recuperación de un solo uso). El secreto se muestra una vez y se guarda solo cifrado (AES-256-GCM) con la clave del entorno `BRANDIUM_2FA_ENCRYPTION_KEY`; sin esa variable no se puede activar. Activar/desactivar cierra las demás sesiones. Detalle y límites en `docs/AUTH.md`.
- **Roles** (`src/server/permissions.ts`, una sola tabla): *propietario* (todo), *gestor* (crea/edita/borra datos de cocina, inventario, compras y finanzas), *solo lectura* (consulta, Brandium AI, comparador e informes). Lo que no está listado y modifica datos exige "gestor". Siempre queda al menos un propietario activo.
- **Actividad**: cada cambio hecho con éxito, cada acceso y cada intento fallido se anota con usuario, fecha y acción. No se guarda el contenido enviado ni las lecturas. La tabla está protegida con disparadores contra UPDATE/DELETE.
- **Negocio y objetivos**: nombre, datos fiscales, IVA y Food Cost por defecto (se proponen en formularios nuevos, no reescriben datos) y objetivo de ingresos mensuales (se muestra en Finanzas).
- **Copia de seguridad**: descarga una copia consistente (`VACUUM INTO`) con todo, incluidos usuarios. **Restaurar** valida el fichero (cabecera, integridad, tablas de Brandium, versión no más nueva) y lo deja preparado; se aplica **al reiniciar el servidor**, guardando antes la base actual como `*.pre-restore-*.bak` y cerrando todas las sesiones.
- Pruebas en `tests/accounts.test.ts` y `tests/auth-s3.test.ts` (y `tests/auth.postgres.test.ts` sobre PostgreSQL real).

## Facturación y suscripciones (S4 · Stripe Billing, modo test)

Planes aprobados el 15 dic 2026, sin IVA: **Esencial 49 €/mes** (1 local, 2 usuarios), **Profesional 79 €/mes**
(el plan a empujar; 1 local, 5 usuarios, informes y Brandium AI) y **Grupo 99 €/mes** (hasta 3 locales,
usuarios ilimitados; en lista de espera hasta su activación). Multilocal y la
comparativa entre locales están implementados (ver `docs/MULTILOCAL.md`), pero
Grupo no se vende hasta activar `BILLING_GRUPO_PURCHASABLE=1`; OCR sigue como
entitlement «próximamente» (las notificaciones existen desde S5 y las fianzas
ya están disponibles). Fuente única de precios/límites: `src/shared/billing.ts`.

Stripe Billing con el SDK oficial, **solo modo test** y solo por variables de entorno
(`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_*`): sin claves no se cobra nada y el panel
(Configuración → Facturación) lo indica sin bloquear la aplicación; una clave de producción impide
arrancar. Checkout, Customer Portal, cambio de plan con prorrateo, cancelación al fin del periodo,
prueba gratuita configurable (`TRIAL_DAYS`) y webhooks firmados idempotentes que son la única confirmación
de pago. Detalle completo, incluidos los pasos que faltan para probar contra Stripe Test Mode real, en
`docs/BILLING.md`. Pruebas en `tests/billing-s4.test.ts` y `tests/billing.postgres.test.ts`.

## Experiencia SaaS (S5 · onboarding, dashboard y notificaciones)

Onboarding en 6 pasos pausable y reanudable con progreso persistente por empresa, dashboard
financiero con periodos y solo datos reales del tenant (estados vacíos honestos), centro de
cuenta (perfil, miembros, facturación/portal Stripe, seguridad, sesiones y cierre de empresa
solo propietario), ayuda con guías/FAQ sin canales de soporte inventados y notificaciones
persistentes leído/no leído aisladas por empresa que solo nacen de hechos reales (stock por
local, fianzas por vencer/vencidas, Food Cost, precios, finanzas, suscripción, invitaciones),
generadas también por un **worker en segundo plano** en el proceso del servidor (intervalo
`BRANDIUM_NOTIFICATIONS_INTERVAL_MS`, defecto 5 min, `0` lo apaga; cada empresa activa en su
contexto RLS, sin duplicados entre pasadas ni instancias gracias al dedupe en base de datos).
Migraciones PostgreSQL `0005_experience.sql` y `0017_notificaciones_worker.sql` (función
estrecha solo-ids) con RLS + FORCE; SQLite v7. Detalle en `docs/EXPERIENCE.md`. Pruebas en
`tests/experience-s5.test.ts`, `tests/experience.postgres.test.ts`,
`tests/notifications-worker.test.ts` y `tests/notifications-worker.postgres.test.ts`.

## Privacidad y RGPD (S6 · centro de privacidad, borradores legales)

Centro de privacidad en Configuración → Privacidad: documentos legales **en borrador pendientes de
revisión jurídica** (política de privacidad, términos con suscripción recurrente, contrato de
encargado art. 28 y política de cookies, en `docs/legal/`) con aceptación versionada registrada por
usuario/empresa separando aceptación contractual, consentimiento y acuse; solicitudes de derechos
(acceso, rectificación, supresión, limitación, portabilidad, oposición, retirada) con estado,
responsable, resolución y registro; exportación de la empresa en JSON/ZIP/CSV solo
propietario/administrador y sin hashes ni tokens; eliminación solo propietario con nombre exacto y
contraseña, que suspende la empresa sin borrar lo que la ley obliga a conservar ni prometer borrado
inmediato de copias; registro interno de incidentes con plazo de 72 h. Solo hay cookies técnicas
necesarias (sesión y CSRF): sin analítica ni publicidad no hay banner, y las preferencias quedan
registradas con lo no esencial rechazado por defecto. Inventario de datos, registro de actividades,
proveedores reales, riesgos/EIPD/DPO y procedimientos en `docs/PRIVACY.md`. **Nada de esto declara
cumplimiento legal definitivo**: faltan identidad legal, proveedores de producción y validación
jurídica. Migración PostgreSQL `0006_privacy.sql` con RLS + FORCE; SQLite v8. Pruebas en
`tests/privacy-s6.test.ts` y `tests/privacy.postgres.test.ts`.

## Límites conocidos

Fase 7:
- **Sin HTTPS propio**: el login protege el acceso, pero la contraseña viaja en claro si se sirve por HTTP. Para exponerlo fuera de tu red, ponlo detrás de un proxy con TLS (la cookie pasa a `Secure` con `X-Forwarded-Proto: https`) y no cambies `HOST` sin eso.
- El límite de intentos usa la IP del socket: detrás de un proxy, todos comparten IP (el límite por correo+IP sigue aplicando). El 2FA TOTP es voluntario por usuario y necesita `BRANDIUM_2FA_ENCRYPTION_KEY` en el entorno para poder activarse. La verificación/recuperación por correo necesitan un proveedor real configurado (Resend/Postmark) con dominio verificado.
- La restauración exige **reiniciar el servidor**; no se hace en caliente. Los usuarios y el registro vuelven al estado de la copia.
- Los movimientos de inventario siguen sin guardar el usuario en su campo `actor`: quién los hizo consta en el registro de actividad, no en el libro.
- Para el rol "solo lectura" la interfaz oculta los botones de edición, pero la garantía real es el servidor (responde 403).
- No hay categorías personalizadas ni inicio de sesión con terceros: no hay servicios externos que los respalden.
- El registro de actividad no tiene purga ni exportación.

Fase 3:
- Sin usuarios: `actor` de los movimientos queda vacío hasta la autenticación (Fase 8). Sin permisos para autorizar negativos.
- Coste por *último* precio de compra (no media ponderada ni FIFO): refleja el precio más reciente, no el de la mercancía que queda en cámara. Otros criterios se podrían añadir sin tocar el libro de movimientos.
- Las compras en moneda distinta del euro, portes, recargos de equivalencia y descuentos globales de factura no están modelados (solo descuento e IVA por línea).
- El inventario no descuenta solo por ventas ni por recetas (no hay ventas todavía): las salidas se registran a mano.
- Un ingrediente = un formato de compra; comparar formatos distintos se hace en €/kg, €/l o €/ud. Peso↔volumen no se convierte.
- El inventario inicial hay que introducirlo con una *corrección* (recuento) o con una compra recibida.
- Las listas se cargan completas (sin paginación): adecuado para un negocio, no para miles de compras.
- Anular una compra restaura el coste anterior solo si ningún cambio posterior lo modificó.

Fase 2:
- El histórico es **por ingrediente**. Aún no hay histórico del coste de cada *receta* en el tiempo (se podría reconstruir a partir de estos registros, pero con las cantidades actuales de la receta, no con las de entonces).
- El histórico del diálogo de edición queda debajo del formulario; hay que desplazarse para verlo.
- Los precios se actualizan a mano: la actualización automática desde facturas llegará con Compras y proveedores.

Fase 1:

- Un solo negocio (desde la Fase 7 con login, pero sin HTTPS propio: ver límites de la Fase 7).
- El margen es **bruto sobre ingredientes**; no incluye personal ni otros gastos.
- Las medias del Dashboard son simples (sin ponderar por ventas, que no existen todavía).
- Análisis de popularidad (ingeniería de menú): el cálculo está implementado y probado (`classifyMenu`), pero la interfaz lo declara no disponible porque no hay datos de ventas.
- Sin exportación de datos (pendiente).
- Los datos de demostración llevan la etiqueta "Demo" y precios ilustrativos; se borran desde la aplicación.


## Operaciones (S7)

Infraestructura, entornos, CI/CD, backups con restauración probada, observabilidad, alertas, escalabilidad y costes: ver [docs/OPERATIONS.md](docs/OPERATIONS.md). Nada está contratado ni desplegado en producción todavía.

## Beta privada (S8)

Preparación de la beta privada con 5-10 establecimientos: feedback clasificado dentro de cada
empresa (**Beta y opiniones**: tipo, prioridad crítica/alta/media/baja, módulo, estado y
satisfacción; cada miembro ve el suyo, propietario/admin gestionan el de su empresa y nadie ve
el de otra), métricas internas de activación calculadas de datos reales y definición medible de
«establecimiento activado». Programa, checklist de incorporación, métricas/objetivos internos,
soporte y checklist de lanzamiento en [docs/BETA.md](docs/BETA.md); materiales comerciales y
guiones de captación preparados (sin enviar) en [docs/COMERCIAL.md](docs/COMERCIAL.md).
**Recomendación S8: NO LISTO PARA BETA con establecimientos reales** hasta hosting/dominio/HTTPS,
correo real, Stripe test validado, revisión legal y decisión sobre el repositorio público.
Sin contactar locales, sin pagos reales y sin lanzamiento público.

## Ventas (Brandium Sales)

Registro manual de ventas/devoluciones por plato e importación del TPV en CSV/Excel con
plantillas descargables, vista previa con errores/duplicados/pendientes y correspondencias
nombre del TPV → receta guardadas. Cada registro vinculado a una receta de Kitchen congela su
coste por ración (coste histórico): el panel muestra facturación bruta, base imponible e IVA
separados, unidades, coste estimado y **margen bruto estimado** (nunca beneficio neto), con
comparativa frente al periodo anterior, evolución diaria/semanal/mensual, rentabilidad y
clasificaciones por plato y cinco informes CSV descargables. Los productos sin vincular cuentan
en facturación pero no en coste ni margen. El empleado solo consulta; escribir exige gestor en
adelante. Guía completa en [docs/SALES.md](docs/SALES.md).

## Importación Inteligente

Puesta en marcha desde Excel/CSV: proveedores, ingredientes, recetas (una fila por
línea), productos de carta/TPV, precios de compra, stock inicial y ventas históricas
(reutilizando Brandium Sales), cada tipo con plantilla descargable CSV/XLSX. Proceso en
5 pasos —subir, analizar, identificar columnas con mapeo del usuario recordado por
empresa, vista previa editable con detección de repetidos/unidades incorrectas/precios
inválidos/recetas incompletas/columnas desconocidas y validar/confirmar—: nada se
inserta sin revisión, la aplicación es transaccional y cada importación queda trazada
y se puede revertir si no hay cambios posteriores. Conversiones kg↔g, litros↔ml y
docenas↔unidades; nunca peso↔volumen sin densidad válida. Asistente de configuración
inicial con progreso/pasos pendientes y objetivo de unos 20 minutos con ficheros
preparados. Facturas por foto: arquitectura OCR preparada, pero **sin proveedor OCR
configurado no se extrae ningún dato** (estado honesto «OCR no configurado»); los
precios nunca se actualizan sin confirmación. Guía completa en
[docs/SMART_IMPORT.md](docs/SMART_IMPORT.md).
