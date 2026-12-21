# Brandium · Beta privada (S8)

> **Estado: preparación interna. NO LISTO PARA BETA con establecimientos
> reales.**
>
> Este documento prepara el programa beta, el onboarding, el feedback, las
> métricas, el soporte y el checklist de lanzamiento. No autoriza contactar
> con locales, cobrar, contratar servicios, desplegar ni lanzar.
>
> Instrucción vigente de Mario: **no contactar con locales hasta que la app
> esté terminada**. S8 es solo preparación.

Numeración: se conservan las secciones 1–6, 9 y 11 del prompt S8. Las
secciones 7–8 (página comercial y estrategia de primeros clientes) están en
[`COMERCIAL.md`](COMERCIAL.md), también como material preparado y sin enviar.

## Resumen honesto del punto de partida

Verificado en el repositorio (S0–S7 en `main`):

- **S1** PostgreSQL como almacenamiento real.
- **S2** multi-tenant con RLS + FORCE y roles
  `owner` / `admin` / `manager` / `employee`.
- **S3** autenticación con Argon2id, sesiones, verificación y recuperación de
  contraseña. **Sin proveedor de correo real todavía**: los correos de
  verificación/recuperación no llegan a un buzón real.
- **S4** Stripe Billing en modo test, **sin claves reales** y sin haber
  validado aún contra Stripe Test Mode real. Planes: Esencial 49 €,
  Profesional 79 € y Grupo 99 €/mes **sin IVA**; anual = mensual × 12
  (588 / 948 / 1.188 €/año sin IVA). Grupo en lista de espera hasta que
  exista multilocal.
- **S5** onboarding de 6 pasos, dashboard financiero, centro de cuenta y
  ayuda, y notificaciones persistentes basadas en hechos reales
  (Profesional/Grupo; no incluidas en Esencial).
- **S6** privacidad y textos legales **en borrador, sin revisión jurídica**.
  No se afirma cumplimiento legal en este documento.
- **S7** infraestructura, observabilidad, backups con restauración probada y
  pruebas de carga **locales**. Nada contratado ni desplegado.
- El repositorio de GitHub es **público** y la decisión sobre ello sigue
  pendiente de Mario.

Brandium AI es un analizador **por reglas** sobre los datos del
establecimiento, no IA generativa. No se prometen ahorros ni resultados
económicos en ningún punto de este documento.

---

## 1. Programa beta privada

### 1.1 Objetivo

Validar con pocos establecimientos reales si un propietario sin perfil
técnico puede registrarse, configurar su negocio, cargar ingredientes y
recetas reales, entender su Food Cost y volver a usar Brandium durante
varias semanas sin ayuda constante. La beta valida producto y operación
(onboarding, soporte, incidencias), no promete crecimiento ni ventas.

### 1.2 Tamaño y perfil

- **5–10 establecimientos** en total. Empezar por una primera cohorte
  pequeña (propuesta interna: 3–5) y ampliar solo si el soporte y las
  incidencias críticas están controlados.
- Tipos: **restaurantes, bares y cafeterías** con un solo local (el
  multilocal no existe; Grupo está en lista de espera).
- Persona de referencia: propietario o encargado con capacidad de decidir y
  de aportar datos reales (carta, precios, ingredientes, proveedores).
- Criterios de encaje propuestos:
  - Carta con platos cuyo coste hoy se calcula «a ojo», en papel o en una
    hoja de cálculo dispersa.
  - Disposición a dedicar una sesión inicial a cargar datos reales y a dar
    feedback semanal breve.
  - Un único local y equipo pequeño (encaja en Esencial o Profesional).
- Criterios de exclusión durante la beta:
  - Necesita multilocal, OCR de albaranes, importación CSV de ventas,
    o informes programados: **no están disponibles** y no se deben
    vender ni prometer con fecha.
  - Necesita integraciones no demostradas (TPV, contabilidad, bancos): no
    se prometen.
  - No puede aportar datos reales mínimos (carta y precios): sin datos
    reales no hay activación medible.

### 1.3 Duración y ritmo (propuesta interna, pendiente de aprobar)

- Duración propuesta por establecimiento: **4–6 semanas** desde el
  onboarding, con revisión de activación a los 14 días (ver §6).
- Contacto de seguimiento propuesto: una revisión breve semanal por el
  canal de soporte que se cree (§9), más registro de feedback (§5).
- Al terminar: entrevista de cierre, decisión de conversión a suscripción
  (solo si el cobro real está autorizado y operativo, ver §11) o salida
  ordenada con exportación/eliminación según el procedimiento de privacidad
  que resulte de la revisión legal.

### 1.4 Condiciones que hay que fijar antes de invitar a nadie

Nada de esto está decidido todavía; debe aprobarlo Mario antes del primer
contacto:

1. Si la beta es gratuita o de pago, y qué ocurre al terminar (precio,
   plan, plazo para decidir). Sin Stripe en producción autorizado y sin
   revisión legal no se puede cobrar.
2. Qué se pide a cambio: feedback, sesiones de observación, permiso (o no)
   para usar su nombre/logo como referencia. Sin permiso expreso, no se usa.
3. Qué datos se tratan, dónde y con qué textos legales ya revisados
   (S6 está en borrador).
4. Canal y horario de soporte reales (§9).
5. Criterio de salida de la beta y de parada si aparece una incidencia
   crítica de seguridad o de datos.

### 1.5 Qué NO es esta beta

- No es un lanzamiento público ni una campaña de captación.
- No se contacta con ningún local hasta que Mario lo autorice y la app esté
  terminada, aunque este documento deje todo preparado.
- No se prometen ahorros, aumento de margen ni resultados: se ofrece ver
  los costes con los datos que el propio establecimiento introduce.

---

## 2. Registro comercial mínimo

Registro interno de establecimientos candidatos y beta. Su finalidad es
seguir el estado comercial y del onboarding, no acumular datos.

### 2.1 Campos mínimos

| Campo | Obligatorio | Notas de minimización |
|---|---|---|
| Código interno (`BETA-01`, `BETA-02`, …) | Sí | Identificador para feedback y métricas sin usar nombres en registros técnicos. |
| Nombre comercial del establecimiento | Sí | Solo el nombre del negocio, no datos de clientes del local. |
| Tipo (restaurante / bar / cafetería / otro) | Sí | Categoría cerrada. |
| Persona de contacto y rol (propietario, encargado…) | Sí | Nombre profesional y rol; nada más. |
| Un único canal de contacto preferido (correo **o** teléfono) | Sí | Guardar solo el canal que la persona facilite para este fin; no acumular ambos «por si acaso». |
| Número aproximado de empleados | No | Rangos (1–5, 6–15, 16+) en vez de cifra exacta si basta. |
| Número de locales | Sí | Si es >1, pasa a lista de espera Grupo; no entra en beta. |
| Problemas que quiere resolver | No | Frases cortas con sus palabras; sin datos de terceros. |
| Herramientas actuales (hoja de cálculo, TPV, gestoría…) | No | Solo nombres de herramientas, sin credenciales ni exportaciones. |
| Nivel de interés (bajo / medio / alto) y fecha | Sí | Valoración interna fechada, no un compromiso del local. |
| Estado comercial | Sí | Ver §2.2. |
| `tenant_id` de Brandium | Solo tras crear la cuenta | Enlace técnico; nunca contraseñas ni códigos. |
| Fechas clave (invitación, onboarding, activación, cierre) | Según avance | Para medir tiempos (§6). |
| Notas de seguimiento | No | Breves y factuales; sin opiniones sobre personas ni datos sensibles. |

**Nunca registrar**: DNI/NIF de personas, datos bancarios o de tarjeta,
contraseñas, códigos de verificación, datos de clientes o empleados del
local, ni información de salud u otras categorías especiales. Si un dato no
sirve para decidir el siguiente paso comercial o de onboarding, no se
guarda.

### 2.2 Estados comerciales

`identificado-interno` → `pendiente-autorizacion-contacto` → `contactado` →
`interesado` → `demo-realizada` → `invitado-beta` → `onboarding` →
`activo-beta` → `pausado` / `descartado` / `lista-espera-grupo` →
`convertido-suscripcion` / `cancelado`.

Mientras siga vigente la instrucción de Mario de no contactar locales, los
únicos estados utilizables son `identificado-interno` y
`pendiente-autorizacion-contacto`. Ningún registro debe avanzar a
`contactado` sin autorización expresa.

### 2.3 Dónde guardarlo (fuera de la app)

- **Fuera de Brandium**: la app no tiene rol de plataforma/operador, y meter
  datos comerciales dentro de un tenant mezclaría datos de clientes con la
  operación interna y rompería el aislamiento pensado en S2. Hasta que
  exista un rol plataforma con permisos y auditoría propios, el registro
  vive fuera.
- **Un único sitio privado** controlado por Mario: una hoja de cálculo o
  CRM sencillo en su cuenta, con acceso restringido solo a quien lo
  necesite, protegido por contraseña y, si el servicio lo permite,
  verificación en dos pasos. Sin copias en el repositorio (que además hoy
  es público), sin enviarlo por canales sin cifrar y sin duplicarlo en
  notas sueltas.
- Copia de seguridad del propio registro dentro de la misma cuenta
  privada; exportación solo cuando haga falta y borrado de la copia tras
  usarla.
- Revisión periódica (propuesta: al cerrar cada cohorte) para borrar o
  anonimizar registros de establecimientos descartados o que pidan no ser
  contactados, conservando solo agregados sin identificar para métricas.
- El fundamento y los plazos de conservación deben salir de la revisión
  legal pendiente (S6); este documento no afirma que el registro cumpla
  ninguna norma.

---

## 3. Onboarding del cliente, paso a paso

Pensado para una sesión acompañada (presencial o remota) con el propietario,
usando **sus datos reales**. Si un dato no existe o no lo tiene a mano, se
deja pendiente y se anota; nunca se rellena con datos ficticios en la cuenta
real. Los datos de demostración solo viven en la demo, marcados como demo.

### 3.0 Antes de la sesión

Precondiciones (hoy bloqueadas, ver §11): app desplegada con dominio y
HTTPS, correo real funcionando para verificación/recuperación, textos
legales revisados y canal de soporte creado. Sin eso no hay onboarding con
un establecimiento real.

Preparación que se pide al establecimiento (mensaje preparado en
[`COMERCIAL.md`](COMERCIAL.md), sin enviar):

- Carta actual con precios de venta.
- Ingredientes principales de sus platos más vendidos y su coste de compra
  aproximado (albarán o factura reciente si lo tiene).
- Proveedores habituales.
- Objetivo de Food Cost si lo tiene pensado; si no, se decide en la sesión
  como referencia interna, sin presentarlo como estándar garantizado.

### 3.1 Sesión paso a paso

1. **Registro y verificación** — El propietario crea su cuenta con su
   correo y una contraseña que solo conoce él (nunca se pide ni se anota).
   Verifica el correo y comprueba que puede cerrar sesión y volver a
   entrar.
2. **Onboarding de la app (6 pasos, S5)** — Bienvenida → establecimiento
   (nombre, tipo, país, moneda, zona horaria) → negocio (empleados,
   locales, tipo de servicio) → finanzas (régimen fiscal, IVA por defecto,
   Food Cost objetivo, objetivo mensual si quiere fijarlo) → Kitchen →
   finalización. Es pausable y reanudable; se explica que puede saltar y
   volver.
3. **Primeros ingredientes** — Alta de al menos 5 ingredientes reales con
   unidad y coste de compra real. Si no conoce un coste, se deja el
   ingrediente pendiente de coste y se anota como tarea, no se inventa.
4. **Primeras recetas** — Al menos 3 recetas reales de su carta con
   ingredientes, cantidades y precio de venta. Revisar juntos el Food Cost
   resultante y qué significa el porcentaje.
5. **Proveedor o compra** — Alta de al menos 1 proveedor real o registro de
   1 compra real, para que el coste de ingredientes tenga origen trazable.
6. **Primer apunte financiero** — Al menos 1 ingreso o gasto real del mes
   en Finanzas, explicando que Brandium no sustituye a su gestoría ni a su
   contabilidad oficial.
7. **Usuarios y roles** — Invitar solo a quien lo necesite con el rol
   mínimo (`employee`/`manager`/`admin` según el caso; `owner` solo el
   propietario). Explicar que cada persona entra con su cuenta.
8. **Dashboard y notificaciones** — Recorrer el dashboard con sus datos
   (o su estado vacío honesto si aún falta carga), y el centro de
   notificaciones: qué hechos generan aviso y que se sincronizan al
   consultar. Notificaciones incluidas en Profesional/Grupo, no en
   Esencial.
9. **Informes y Brandium AI (según plan)** — Si el plan es Profesional,
   generar un informe real (CSV/PDF) y mostrar Brandium AI explicando que
   trabaja **por reglas** sobre sus datos: detecta y sugiere, no inventa
   cifras ni garantiza resultados.
10. **Cierre de sesión** — Resumen de lo configurado, tareas pendientes
    anotadas, canal de soporte y cómo pedir ayuda, fecha de revisión a los
    14 días.

### 3.2 Checklist verificable (sin datos ficticios)

Cada punto se marca solo con evidencia observable en la cuenta real. Si no
aplica, se marca `no-aplica` con el motivo; si falta, `pendiente` con fecha
objetivo. Nunca se marca hecho con datos de ejemplo.

| # | Verificación | Evidencia | Responsable |
|---|---|---|---|
| 1 | Cuenta creada y correo verificado | Estado verificado en la cuenta; acceso correcto tras cerrar sesión | Propietario |
| 2 | Onboarding completado o pausado conscientemente | Paso guardado / resumen de finalización | Propietario |
| 3 | Perfil del establecimiento con datos reales | Nombre, tipo, moneda y zona horaria revisados en Configuración | Propietario |
| 4 | Food Cost objetivo definido (o decisión de no fijarlo) | Valor en Finanzas del onboarding/configuración | Propietario |
| 5 | ≥5 ingredientes reales con coste | Conteo en Kitchen | Propietario |
| 6 | ≥3 recetas reales con precio de venta | Conteo y Food Cost visible por receta | Propietario |
| 7 | ≥1 proveedor o ≥1 compra real registrada | Conteo en compras/proveedores | Propietario |
| 8 | ≥1 apunte financiero real del periodo | Apunte visible en Finanzas | Propietario |
| 9 | Usuarios invitados con rol mínimo (o decisión de trabajar solo) | Lista de miembros y roles | Propietario |
| 10 | Dashboard revisado con sus datos | Recorrido hecho en sesión; estados vacíos entendidos | Ambos |
| 11 | Notificaciones entendidas (si el plan las incluye) | Centro de notificaciones abierto y explicado | Ambos |
| 12 | Sabe cómo pedir ayuda y recuperar su cuenta | Canal de soporte y recuperación explicados sin compartir contraseñas | Ambos |
| 13 | Revisión a 14 días agendada | Fecha anotada en el registro comercial (§2) | Interno |

### 3.3 Primera semana y revisión a 14 días

- Días 1–3: completar ingredientes/recetas pendientes; resolver dudas por
  el canal de soporte; registrar cada fricción como feedback (§5).
- Días 4–7: segundo apunte financiero o compra; revisar notificaciones;
  primera mirada a un informe si el plan lo incluye.
- Día 14: comprobar la definición de «establecimiento activado» (§6.2),
  entrevista breve (qué entiende, qué le confunde, qué echa en falta) y
  decisión: seguir, reforzar onboarding o pausar.

---

## 4. Evaluación UX para un propietario novato

> Esto es una **evaluación documental e hipótesis a validar** con los
> primeros usuarios beta, no un estudio con usuarios reales ya realizado.
> Ninguna afirmación de esta sección debe presentarse fuera como «probado
> con clientes».

### 4.1 Método propuesto para validarla en la beta

- 5 tareas observadas sin ayuda (salvo bloqueo total): crear un
  ingrediente, crear una receta con precio, encontrar el Food Cost de un
  plato, registrar un gasto y localizar cómo pedir ayuda.
- Pensar en voz alta; anotar tiempo, errores, retrocesos y frases literales
  (con su permiso), ligados al código `BETA-xx`, sin datos sensibles.
- Cerrar con tres preguntas: qué cree que hace Brandium, qué número le ha
  parecido más útil y qué le ha confundido más.

### 4.2 Qué probablemente entiende bien

- La idea central «cuánto me cuesta cada plato» si el primer Food Cost
  aparece pronto con una receta suya.
- El onboarding por pasos con progreso guardado y opción de pausar/saltar.
- Los estados vacíos que dicen qué falta y ofrecen la acción para crearlo,
  en vez de cifras de ejemplo.
- Las notificaciones ligadas a hechos concretos (plato sobre objetivo,
  stock bajo, compra pendiente de recibir).

### 4.3 Qué probablemente le confunde (hipótesis)

| Concepto | Confusión probable | Riesgo |
|---|---|---|
| Food Cost % | No saber si es sobre precio con o sin IVA, ni qué incluye (solo ingredientes o también personal) | Desconfiar del número o compararlo mal |
| Margen vs resultado vs Food Cost | Mezclar los tres indicadores del dashboard | Conclusiones económicas erróneas |
| IVA por defecto y régimen fiscal | No saber qué poner; miedo a «hacerlo mal» ante Hacienda | Abandono en el paso de finanzas |
| Empresa / tenant / local | No entender qué es «la empresa activa» si solo tiene un bar | Miedo a tocar algo de otro |
| Roles owner/admin/manager/employee | No saber qué puede ver/hacer cada rol | Invitar con más permisos de los necesarios |
| Brandium AI | Esperar un chat generativo que «lo sabe todo» | Decepción o confianza excesiva en sugerencias por reglas |
| Notificaciones al consultar | Esperar aviso instantáneo en el móvil | Creer que «no avisa» |
| Planes y límites | No saber qué pasa si supera usuarios o qué incluye Esencial frente a Profesional | Miedo a contratar o a quedarse bloqueado |
| Grupo en lista de espera | Creer que puede contratar multilocal hoy | Expectativa falsa |
| Prueba gratuita y cancelación | No saber si le cobrarán al terminar o si pierde sus datos al cancelar | No empezar la prueba |
| Cierre de empresa | Confundirlo con cancelar la suscripción | Suspender su acceso sin querer |

### 4.4 Correcciones seguras propuestas (sin tocar código en S8)

Propuestas de bajo riesgo, a priorizar tras observar la beta. Ninguna se
implementa en esta tarea:

1. **Microcopy junto a cada indicador**: una línea que defina Food Cost,
   margen y resultado donde aparecen, con enlace a Ayuda.
2. **Ejemplo etiquetado y separado**: si se muestra un ejemplo de cálculo,
   que viva en Ayuda/demo y diga «ejemplo», nunca mezclado con sus datos.
3. **Glosario breve en Ayuda** con los términos de §4.3 en lenguaje llano.
4. **Checklist de activación visible** tras el onboarding con los conteos
   reales (ingredientes, recetas con precio, proveedor/compra, apunte) y
   enlace directo a cada acción.
5. **Explicación de roles en la invitación**: una frase por rol sobre qué
   podrá ver y hacer antes de enviarla.
6. **Aviso claro en Brandium AI**: «análisis por reglas sobre tus datos; no
   es un chat ni garantiza resultados», visible donde se usa.
7. **Texto honesto en notificaciones**: «los avisos se actualizan cuando
   entras en Brandium», hasta que exista otro mecanismo demostrado.
8. **Confirmaciones reforzadas** en acciones delicadas (cierre de empresa,
   cancelación) explicando la diferencia entre cancelar suscripción y
   cerrar la empresa, y que cancelar no borra datos.
9. **Valores por defecto explicados** en finanzas (moneda, zona horaria,
   IVA) con «puedes cambiarlo luego en Configuración».

Criterio de aceptación de cada corrección: un propietario novato completa
la tarea correspondiente sin ayuda y explica el concepto con sus palabras.

---

## 5. Feedback clasificado

### 5.1 Qué se registra por cada feedback

| Campo | Notas |
|---|---|
| ID y fecha | `FB-0001`, fecha de recepción |
| Código de establecimiento | `BETA-xx` y `tenant_id` si existe; sin nombres en registros técnicos |
| Módulo | Kitchen / compras / inventario / Finanzas / dashboard / informes / Brandium AI / notificaciones / onboarding / cuenta y roles / facturación / ayuda / otro |
| Tipo | Error, confusión UX, dato incorrecto, rendimiento, seguridad, privacidad, facturación, petición de función, duda |
| Severidad | Crítica / alta / media / baja (§5.2) |
| Descripción y pasos para reproducir | Sin contraseñas, tarjetas ni datos de clientes del local |
| Impacto y workaround | Qué no puede hacer y si hay alternativa temporal |
| Entorno | Navegador/dispositivo si es relevante; versión o fecha del despliegue |
| Estado | Nuevo → triado → en curso → resuelto → verificado con el cliente / descartado con motivo |
| Responsable y fechas | Quién lo lleva, fecha objetivo y fecha de cierre |

### 5.2 Severidades

- **Crítica**: pérdida o exposición de datos, acceso de un tenant a datos de
  otro, imposibilidad de entrar, cobro incorrecto, o caída total. Se
  escala de inmediato a Mario, se detiene la ampliación de la cohorte y se
  comunica al afectado con honestidad (§9.4).
- **Alta**: una función principal no se puede completar (crear receta,
  registrar compra/apunte, ver el dashboard) sin workaround razonable.
- **Media**: se puede trabajar pero con fricción, confusión repetida o
  workaround claro.
- **Baja**: mejora, texto confuso puntual, petición de función o detalle
  visual.

### 5.3 Proceso

1. Todo feedback entra por el canal de soporte (§9) y se registra el mismo
   día en el registro de feedback (fuera de la app, junto al registro
   comercial, hasta que exista rol plataforma).
2. Triaje propuesto: revisión diaria de críticos/altos y semanal del resto
   durante la beta. Duplicados se enlazan al caso principal y cuentan como
   señal de frecuencia.
3. Cada caso lleva severidad, módulo y tenant (código) para poder ver
   patrones: p. ej. «3 de 6 establecimientos se atascan en el mismo paso».
4. Cierre solo tras verificar la corrección; si el cliente puede
   confirmarlo, se anota su confirmación. Descartar exige motivo escrito
   (fuera de alcance, no reproducible con datos aportados, función no
   disponible como multilocal/OCR…).
5. Las peticiones de funciones no disponibles se registran como señal, sin
   prometer fechas.
6. Nunca se pide al cliente su contraseña, códigos o datos de tarjeta para
   «reproducir» un problema.

Los tiempos de respuesta objetivo son **objetivos internos** (§9.2), no
compromisos contractuales, hasta que Mario decida otra cosa con revisión
legal.

---

## 6. Métricas de la beta

### 6.1 Definiciones

Muestra pequeña (5–10): se informan siempre **numerador y denominador**
(«4 de 6»), no solo porcentajes.

| Métrica | Definición medible | Fuente / nota |
|---|---|---|
| Establecimientos registrados | Tenants creados con cuenta verificada en el periodo | App; excluir cuentas internas y demo |
| Establecimientos activados | Cumplen la definición de §6.2 | Conteos reales por tenant |
| Tasa de activación | Activados / registrados de la cohorte | A 14 días desde el registro |
| Tiempo hasta activación | Días desde registro hasta cumplir §6.2 (mediana) | Fechas del registro comercial + conteos |
| Usuarios activos | Usuarios únicos con al menos una acción significativa (crear/editar ingrediente, receta, compra, apunte, generar informe) en 7 y 30 días; el login solo no cuenta | Requiere instrumentación o registro de actividad; si no existe el evento, no se inventa |
| Frecuencia de uso | Días distintos con actividad por establecimiento y semana | Misma fuente que usuarios activos |
| Recetas creadas | Total y por establecimiento; y recetas **con precio de venta** | Kitchen |
| Ingredientes creados | Total y por establecimiento; y con coste informado | Kitchen |
| Uso de Kitchen | Establecimientos con ≥1 creación/edición en Kitchen en 7 días | Eventos/actividad |
| Uso del dashboard | Establecimientos que abren el dashboard en 7 días | Requiere evento de visita; si no está instrumentado, marcar «sin medir» |
| Uso de informes | Informes generados (CSV/PDF) y establecimientos que generan ≥1 en 30 días | Solo planes que los incluyen |
| Incidencias abiertas / resueltas | Conteo por severidad (§5) y antigüedad de las abiertas | Registro de feedback |
| Tiempo de resolución | Mediana por severidad, de recepción a verificado | Registro de feedback |
| Cancelaciones | Suscripciones canceladas / activas en el periodo, con motivo si lo dan | Stripe cuando exista cobro real; en beta sin cobro, «abandonos» |
| Conversión beta → suscripción | Establecimientos beta que contratan un plan de pago / establecimientos que completan la beta | Solo medible tras autorizar cobro real |

Reglas de medición:

- Solo datos agregados por cohorte en informes internos; ningún ranking
  identificando establecimientos se comparte fuera.
- Si una métrica no se puede medir con la instrumentación actual, se anota
  «sin medir» y se propone la instrumentación mínima; nunca se estima como
  si fuera un dato.
- La actividad de cuentas internas, demo y pruebas se excluye siempre.

### 6.2 «Establecimiento activado» (definición medible)

Un establecimiento está **activado** cuando cumple **todo** esto dentro de
los **14 días** siguientes a su registro:

1. Onboarding completado.
2. ≥5 ingredientes reales creados.
3. ≥3 recetas reales con precio de venta.
4. ≥1 proveedor creado **o** ≥1 compra registrada.
5. ≥1 apunte financiero real.
6. Actividad significativa en **≥2 días distintos** dentro de esos 14 días.

Justificación: exige datos reales suficientes para que el Food Cost y el
dashboard digan algo (no basta registrarse), un origen de coste
(proveedor/compra), un primer dato financiero y una segunda visita que
distingue curiosidad de uso. Es la misma vara que el checklist de §3.2, así
que onboarding y métrica no se contradicen.

### 6.3 Objetivos internos de la beta

> **Objetivos internos** para decidir si ampliar cohorte o corregir antes.
> No son promesas a clientes ni previsiones de ventas.

| Objetivo interno | Meta propuesta | Lectura si no se cumple |
|---|---|---|
| Establecimientos en beta | 5–10, empezando por 3–5 | No ampliar hasta controlar soporte |
| Activación a 14 días | ≥70 % de la cohorte | Revisar onboarding y §4 antes de invitar a más |
| Tiempo mediano hasta activación | ≤7 días | Detectar en qué paso se atascan |
| Actividad en semanas 3–4 | ≥60 % con actividad semanal | El valor no se percibe o falta hábito: entrevistar |
| Incidencias críticas abiertas | 0 sin plan de contención | Parar ampliación hasta resolver |
| Resolución de altas | Mediana ≤3 días laborables (interno) | Revisar capacidad antes de crecer |
| Conversión beta → suscripción | Registrar el dato; meta interna orientativa 30–50 % de quienes completan la beta | Con n pequeño, manda la entrevista de cierre, no el % |

### 6.4 Ritmo de revisión

Informe semanal interno de una página: cohorte, registrados, activados
(n/n), frecuencia, uso por módulo, incidencias por severidad, abandonos y
tres aprendizajes con su feedback enlazado. Al cerrar la cohorte, revisión
completa antes de decidir la siguiente o el lanzamiento.

---

## 9. Soporte

### 9.1 Canal: pendiente de crear

**Hoy no existe canal de soporte publicado.** La ayuda de la app (S5) ya
evita inventar una dirección. Antes de invitar a la beta hay que decidir y
crear:

- Un **único canal principal** (p. ej. un correo de soporte propio) y, si
  se ofrece, un canal secundario. No se publica ninguno hasta que exista y
  alguien lo atienda.
- Horario de atención realista y quién responde si Mario no está.
- Dónde se registran los casos (registro de feedback de §5, fuera de la
  app hasta tener rol plataforma).

Hasta entonces, ningún texto comercial debe prometer un canal, horario o
tiempo de respuesta concretos.

### 9.2 Registro, clasificación y seguimiento

1. Acuse de recibo con número de caso (`FB-xxxx`) y qué pasará después.
2. Clasificación por severidad, módulo y tenant (§5) el mismo día.
3. Actualización al cliente cuando cambie el estado o pase el plazo que se
   le haya dicho, aunque sea «seguimos en ello».
4. Cierre con explicación llana de qué pasaba, qué se ha hecho y cómo
   comprobarlo; verificación con el cliente cuando sea posible.

Objetivos internos de primera respuesta (no contractuales): crítica, lo
antes posible en horario de soporte; alta, 1 día laborable; media/baja,
2–3 días laborables. A revisar con la capacidad real.

Plantillas preparadas (sin enviar, canal entre corchetes):

- **Acuse**: «Hola [nombre], gracias por avisarnos. Tu caso es el
  [FB-xxxx] y lo estamos revisando. Te escribimos por [canal] en cuanto
  tengamos novedades. No nos envíes tu contraseña ni datos de tarjeta:
  nunca te los pediremos.»
- **Actualización**: «Hola [nombre], sobre tu caso [FB-xxxx]: [estado en
  una frase]. Siguiente paso: [paso y plazo].»
- **Cierre**: «Hola [nombre], tu caso [FB-xxxx] está resuelto: [qué pasaba
  y qué hemos hecho]. ¿Puedes comprobar que ya te funciona? Si vuelve a
  pasar, responde a este mensaje.»

### 9.3 FAQ de soporte (temas, respuestas en Ayuda)

La base de respuestas vive en la Ayuda de la app (S5) y crece con el
feedback real. Temas mínimos antes de la beta:

- Cómo crear ingredientes y recetas y qué significa el Food Cost.
- Qué incluye cada indicador del dashboard y por qué puede salir vacío.
- Cómo invitar usuarios y qué puede hacer cada rol.
- Planes, límites y qué pasa si se superan; Grupo en lista de espera.
- Prueba gratuita, contratación y cancelación (cuando el cobro real
  exista): cancelar no borra datos; cerrar la empresa es otra cosa.
- Notificaciones: qué hechos avisan y que se actualizan al entrar.
- Brandium AI por reglas: qué analiza y qué no hace.
- Qué no hace Brandium: no sustituye gestoría/contabilidad oficial, sin
  multilocal/OCR/CSV de ventas/informes programados por ahora.

### 9.4 Incidencias críticas

Playbook mínimo:

1. **Contener**: si hay sospecha de datos cruzados entre tenants o de
   acceso no autorizado, detener la ampliación de la beta, preservar
   evidencias (registros, horas, IDs) y no borrar nada.
2. **Escalar a Mario de inmediato** con hechos: qué, desde cuándo, a
   cuántos establecimientos afecta, qué se ha comprobado.
3. **Comunicar** a los afectados lo que se sabe y lo que no, sin minimizar
   ni especular; siguiente actualización con hora comprometida.
4. **Corregir y verificar** con el cliente antes de cerrar; registrar causa
   y medida para que no se repita.
5. Si puede haber brecha de datos personales, seguir el procedimiento de
   brechas de S6 **una vez revisado jurídicamente**; este documento no
   sustituye ese procedimiento ni afirma plazos legales.

### 9.5 Recuperación de cuenta

- Vía principal: recuperación por correo de S3, **cuando exista proveedor
  de correo real**; hoy es un bloqueo (§11).
- Soporte nunca pide contraseñas ni códigos de verificación, y nunca
  «entra como» el cliente.
- Si el propietario pierde el acceso a su correo, procedimiento manual con
  verificación de identidad proporcional, definido y aprobado antes de la
  beta; sin ese procedimiento, no se hacen excepciones improvisadas.
- Cierre de todas las sesiones y cambio de contraseña desde Mi cuenta
  (S5) como respuesta ante sospecha de acceso ajeno.

### 9.6 Base de conocimientos

- Estructura: primeros pasos (onboarding), Kitchen/Food Cost, compras e
  inventario, Finanzas, dashboard e informes, notificaciones, Brandium AI,
  cuenta/roles/planes, problemas frecuentes.
- Cada artículo: problema en lenguaje del cliente, pasos numerados,
  capturas **sin datos reales de ningún establecimiento** (demo marcada
  como demo) y fecha de revisión.
- Nace de casos reales de soporte: cada incidencia repetida dos veces se
  convierte en artículo o en corrección UX (§4.4).
- Límites del soporte: no se da asesoría fiscal, legal ni contable; se
  remite a su gestoría. No se configuran datos por el cliente sin su
  permiso y registro de lo hecho.

---

## 11. Checklist de lanzamiento y recomendación

### 11.1 Estado honesto

| Área | Estado | Evidencia / bloqueo |
|---|---|---|
| PostgreSQL (S1) | Hecho | En `main`; falta entorno real donde desplegarlo |
| Multi-tenant RLS + FORCE y roles (S2) | Hecho | En `main` |
| Auth Argon2id, sesiones, verificación/recuperación (S3) | Parcial | Código hecho; **sin proveedor de correo real** los correos no llegan |
| Stripe Billing (S4) | Parcial | Solo test, sin claves; **sin validar contra Stripe Test Mode real**; producción sin autorizar |
| Onboarding, dashboard, notificaciones, ayuda (S5) | Hecho | En `main`; notificaciones se sincronizan al consultar |
| Privacidad y textos legales (S6) | Borrador | **Sin revisión jurídica**; datos de la empresa sin completar |
| Infraestructura, observabilidad, backups (S7) | Preparado en local | Restauración probada y carga local; **nada contratado ni desplegado** |
| Hosting, dominio y HTTPS | Pendiente | Bloqueo para cualquier establecimiento real |
| Correo transaccional real | Pendiente | Bloqueo para verificación/recuperación y bienvenida |
| Stripe test validado → producción autorizada | Pendiente | Primero test real; producción solo con decisión expresa de Mario |
| Revisión legal y datos de empresa | Pendiente | Bloqueo para cobrar y para tratar datos de clientes |
| Repositorio GitHub público | Pendiente de decisión | Mario debe decidir si pasa a privado antes de operar |
| Canal de soporte | Pendiente de crear | Sin canal no hay beta atendible (§9.1) |
| Registro comercial y de feedback | Preparado (este documento) | Falta crear el sitio privado y usarlo (§2.3) |
| Material comercial y guiones | Preparado | [`COMERCIAL.md`](COMERCIAL.md); prohibido enviar hasta autorización |
| Contacto con locales | **No autorizado aún** | Instrucción de Mario: no contactar hasta app terminada |
| Grupo / multilocal | Lista de espera | Multilocal implementado; no vender hasta activar BILLING_GRUPO_PURCHASABLE=1 (decisión de Mario) |
| Fianzas, CSV de ventas, OCR, informes programados | No disponibles | No vender ni prometer con fecha |

### 11.2 Orden mínimo para desbloquear la beta

1. Decidir repositorio público/privado y datos de empresa.
2. Contratar hosting y dominio, desplegar con HTTPS y backups del entorno
   real con restauración probada allí.
3. Proveedor de correo real y prueba de verificación/recuperación de
   principio a fin.
4. Revisión jurídica de privacidad y textos legales; completar datos de
   empresa y condiciones de la beta (§1.4).
5. Validar Stripe en Test Mode real; solo después, y con autorización
   expresa de Mario, claves de producción e IVA/facturación legal.
6. Crear canal de soporte, registro comercial privado y base de
   conocimientos mínima.
7. Ensayo interno completo del onboarding (§3) con una cuenta de prueba
   propia, sin datos de terceros.
8. Autorización expresa de Mario para contactar con la primera cohorte.

### 11.3 Recomendación

**NO LISTO PARA BETA con establecimientos reales.** Faltan hosting, dominio
y HTTPS, correo real, Stripe test validado (y después producción
autorizada), revisión legal, datos de empresa y la decisión sobre el
repositorio público. Invitar hoy a un local real prometería una app que aún
no puede recibirlo con garantías.

**Sí listo para preparar internamente**: programa, registro, onboarding,
feedback, métricas, soporte y material comercial quedan definidos en S8
para ejecutar en cuanto se desbloqueen los puntos de §11.2. La
«reclutación» en esta fase es solo interna —perfil, criterios y registro
vacío— **sin contactar con ningún local**, conforme a la instrucción de
Mario.
