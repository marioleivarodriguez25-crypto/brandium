# Brandium · Material comercial (S8)

> **Estado: PREPARADO, NO ENVIAR.** Todo el copy, guiones y plantillas de
> este documento están listos para usar cuando Mario autorice contactar con
> locales. Hoy no se envía nada ni se contacta con nadie: instrucción de
> Mario, no contactar hasta que la app esté terminada.
>
> Numeración: secciones 7–8 del prompt S8. El programa beta, onboarding,
> métricas, soporte y checklist de lanzamiento están en
> [`BETA.md`](BETA.md).

## Reglas de honestidad comercial (aplican a todo el documento)

- Precios: Esencial **49 €**, Profesional **79 €**, Grupo **99 €/mes sin
  IVA**. Anual = mensual × 12 (588 / 948 / 1.188 €/año sin IVA). Grupo en
  **lista de espera** hasta su activación: no se vende hoy (multilocal ya está implementado).
- **No se prometen ahorros, aumento de margen ni resultados.** Brandium
  muestra costes y resultados a partir de los datos que introduce el
  establecimiento; decidir precios o carta es del propietario.
- **Brandium AI trabaja por reglas** sobre los datos del establecimiento:
  detecta hechos y sugiere revisiones. No es IA generativa ni un chat que
  lo sabe todo.
- **Disponible hoy** (S0–S7 en `main`, pendiente de despliegue): Kitchen y
  Food Cost, ingredientes/proveedores/compras, inventario básico con
  alertas, Finanzas, dashboard, onboarding, usuarios con roles,
  notificaciones (Profesional/Grupo), 5 informes CSV/PDF y Brandium AI por
  reglas (Profesional/Grupo), centro de cuenta y ayuda.
- **No vender ni prometer con fecha**: multilocal/Grupo (implementado,
  en lista de espera hasta su activación), OCR de albaranes e
  importación CSV de ventas e informes programados.
  Tampoco integraciones no demostradas (TPV, contabilidad, bancos).
- No se publican canal de soporte, horario, duración de prueba ni
  condiciones de contratación hasta que existan y estén aprobados
  (ver bloqueos en `BETA.md` §11). Los huecos van entre [corchetes].

---

## 7. Página comercial y materiales de venta

### 7.1 Copy de la página comercial (borrador listo para publicar tras desbloquear)

**Titular**

> ¿Sabes cuánto te cuesta cada plato?

**Subtítulo**

> Brandium calcula el Food Cost de tu carta con tus ingredientes, tus
> proveedores y tus precios, y te muestra el resultado de tu negocio mes a
> mes. Sin hojas de cálculo sueltas y sin cifras inventadas: todo sale de
> los datos que tú introduces.

**Llamada a la acción** (activar solo cuando exista el destino real)

> [Solicitar acceso a la beta privada] · [Ver planes]

**El problema**

> La mayoría de bares, cafeterías y restaurantes ponen precios «a ojo» o
> con una hoja de cálculo que nadie actualiza. Cuando sube el precio de un
> ingrediente, el plato sigue costando lo mismo en la carta… pero ya no
> deja lo mismo. Brandium te enseña ese número plato a plato para que
> decidas con datos.

**Cómo funciona (3 pasos)**

1. **Carga tus ingredientes y recetas.** Con su coste de compra y tu precio
   de venta. El onboarding te guía paso a paso y guarda tu progreso.
2. **Mira tu Food Cost.** Cada plato muestra qué porcentaje del precio se
   va en ingredientes y cuáles superan tu objetivo.
3. **Sigue tu mes.** Compras, inventario, ingresos y gastos alimentan un
   dashboard con tu resultado mensual y avisos cuando algo se sale de lo
   previsto.

**Cierre**

> Empieza por tus platos más vendidos. Con cinco ingredientes y tres
> recetas ya ves tu primer Food Cost real.

*(Sin testimonios ni logos de clientes hasta tener permiso expreso de
establecimientos reales. Sin cifras de ahorro.)*

### 7.2 Presentación breve (30 segundos, para decir o enviar)

> Brandium es una aplicación para bares, cafeterías y restaurantes que
> calcula cuánto cuesta cada plato de la carta. Introduces tus
> ingredientes con su coste, montas las recetas con su precio de venta y
> ves el Food Cost de cada plato, además de tus compras, tu inventario y el
> resultado del mes en un solo panel. Te avisa, por ejemplo, si un plato se
> pasa de tu objetivo de coste o si el stock está bajo. Está pensada para
> propietarios, sin necesidad de ser técnico, y cada negocio ve solo sus
> datos.

### 7.3 Módulos

| Módulo | Qué hace | Plan |
|---|---|---|
| Kitchen y Food Cost | Ingredientes, recetas con precio y coste por plato frente a tu objetivo | Todos |
| Proveedores y compras | Proveedores, compras y recepción; el coste de ingredientes con origen | Todos |
| Inventario básico | Stock con alertas de nivel bajo o agotado | Todos |
| Finanzas | Apuntes de ingresos y gastos y resumen mensual | Todos |
| Dashboard | Ingresos, gastos, resultado, margen y Food Cost del periodo con evolución mensual | Todos |
| Onboarding guiado | Configuración en 6 pasos, pausable y reanudable | Todos |
| Usuarios y roles | Propietario, administrador, encargado y empleado, cada uno con su acceso | Todos (límites por plan) |
| Notificaciones | Avisos por hechos reales: plato sobre objetivo, subida de precio, stock bajo, compra pendiente, resultado negativo | Profesional y Grupo |
| Informes | 5 informes (costes, inventario, compras, movimientos y resultado) en CSV y PDF | Profesional y Grupo |
| Brandium AI | Análisis por reglas sobre tus datos: detecciones y sugerencias de revisión | Profesional y Grupo |
| Centro de cuenta y ayuda | Cuenta, empresa, facturación, seguridad y guías por módulo | Todos |

No anunciar como contratables hoy: multilocal/Grupo (lista de espera),
importación CSV de ventas, OCR de albaranes, informes programados e
integraciones con TPV/contabilidad/bancos.

### 7.4 Beneficios (formulados sin promesas de resultado)

- **Ver el coste real de cada plato** con tus precios de compra, en vez de
  estimarlo de memoria.
- **Detectar platos sobre tu objetivo** de Food Cost y decidir si ajustas
  precio, receta o proveedor. La decisión y el resultado son tuyos;
  Brandium aporta el número.
- **Ordenar compras e inventario** en el mismo sitio donde calculas
  costes, con alertas de stock bajo.
- **Revisar el mes de un vistazo**: ingresos, gastos y resultado sin montar
  una hoja nueva cada mes.
- **Trabajar con tu equipo con roles**, sin compartir una única contraseña.
- **Datos de tu negocio separados** de los de cualquier otro
  establecimiento, con acceso por usuario.

### 7.5 Guion de demo (15–20 minutos)

Preparación: demo con datos de ejemplo **marcados como demo**, o datos
reales del establecimiento solo si él los aporta y da permiso. Nunca
presentar datos de ejemplo como si fueran de un cliente real.

| Min | Bloque | Qué enseñar y decir |
|---|---|---|
| 0–2 | Apertura | «¿Sabes cuánto te cuesta tu plato más vendido?» Escuchar cómo lo calcula hoy y qué le preocupa. |
| 2–6 | Kitchen | Crear/abrir una receta: ingredientes, cantidades, precio de venta y Food Cost resultante frente al objetivo. «Este porcentaje sale de tus costes; si sube un ingrediente, lo ves aquí.» |
| 6–9 | Compras e inventario | Proveedor, compra y stock; alerta de stock bajo. «El coste no se teclea en el aire: viene de tus compras.» |
| 9–12 | Finanzas y dashboard | Apunte de ingreso/gasto y resultado del mes con evolución. Aclarar: «No sustituye a tu gestoría; es tu panel de gestión.» |
| 12–14 | Notificaciones e informes | Un aviso real (plato sobre objetivo) y un informe CSV/PDF. Solo Profesional: decirlo. |
| 14–16 | Brandium AI | Una detección por reglas sobre los datos mostrados. «No es un chat: son reglas que revisan tus números y te señalan qué mirar.» |
| 16–20 | Cierre | Resumen con sus palabras, plan que encaja y siguiente paso: beta/onboarding acompañado o lista de espera si es multilocal. Preguntar qué le falta para decidir. |

Si pide algo no contratable hoy (multilocal/Grupo, OCR, CSV de ventas,
informes programados, integración TPV): «Hoy no lo hace. Lo apunto como
petición, pero no te lo prometo ni te doy fecha.» Y se registra como
feedback (`BETA.md` §5).

### 7.6 Tabla de precios

Precios **sin IVA**. Anual = mensual × 12, sin descuento por pago anual.

| | Esencial | Profesional ⭐ | Grupo |
|---|---|---|---|
| Precio mensual | 49 €/mes | 79 €/mes | 99 €/mes |
| Precio anual | 588 €/año | 948 €/año | 1.188 €/año |
| Locales | 1 | 1 | Hasta 3 — **lista de espera** |
| Usuarios | 2 | 5 con roles | Ilimitados |
| Kitchen/Food Cost, compras, inventario básico, Finanzas, dashboard | Sí | Sí | Sí |
| Notificaciones | No | Sí | Sí |
| 5 informes CSV/PDF | No | Sí | Sí |
| Brandium AI (por reglas) | No | Sí | Sí |
| Disponibilidad | [al lanzar] | [al lanzar] | Lista de espera hasta su activación |

Notas obligatorias junto a la tabla al publicarla: IVA no incluido; Grupo
no contratable hasta su activación; canal y horario de soporte
solo cuando existan; duración de la prueba gratuita solo cuando esté
fijada y operativa.

### 7.7 Preguntas frecuentes (FAQ comercial)

**¿Qué necesito para empezar?**
Tu carta con precios y los ingredientes de tus platos principales con su
coste de compra. El onboarding te guía y puedes pausarlo y seguir otro día.

**¿Qué es el Food Cost?**
El porcentaje del precio de venta de un plato que se va en ingredientes.
Brandium lo calcula con los costes y precios que introduces y lo compara
con el objetivo que tú fijes.

**¿Brandium me garantiza ahorrar o ganar más?**
No. Te muestra tus costes y tu resultado para que decidas mejor. El
resultado depende de tus decisiones y de tu negocio.

**¿Sustituye a mi gestoría o a mi TPV?**
No. Es una herramienta de gestión de costes y finanzas del día a día. No
hace tu contabilidad oficial ni se integra hoy con TPV, contabilidad o
bancos.

**Tengo varios locales, ¿puedo usarlo?**
El plan Grupo (hasta 3 locales, con comparativa entre locales) está en
lista de espera hasta su activación. Hoy no se vende todavía.

**¿Qué es Brandium AI?**
Un análisis por reglas sobre tus datos: detecta platos sobre objetivo,
subidas de precio o stock bajo y te sugiere qué revisar. No es IA
generativa y no inventa cifras.

**¿Puedo dar acceso a mi encargado o a mi equipo?**
Sí, con roles y cada persona con su cuenta, hasta el límite de usuarios de
tu plan (2 en Esencial, 5 en Profesional).

**¿Cómo se contrata y cómo se cancela?** *(publicar solo cuando el cobro
real esté operativo y las condiciones revisadas)*
[Contratación en línea con pago seguro; cancelación desde tu cuenta con
efecto al final del periodo ya pagado; cancelar no borra tus datos.]

**¿Hay prueba gratuita?** *(publicar solo con duración fijada)*
[Duración y condiciones por confirmar antes del lanzamiento.]

### 7.8 Contratación y cancelación (texto preparado, no publicar aún)

> Contratas en línea eligiendo plan y periodicidad (mensual o anual).
> Precios sin IVA; el IVA aplicable se muestra antes de pagar según la
> facturación vigente. Puedes cambiar de plan desde tu cuenta; si bajas a
> un plan con menos usuarios de los que tienes activos, te pediremos
> ajustar el equipo antes. Puedes cancelar cuando quieras desde
> Configuración → Facturación: mantienes el acceso hasta el final del
> periodo pagado, puedes reactivar antes de que termine y cancelar no
> borra tus datos. Cerrar la empresa es una acción distinta y separada.

Este texto solo se publica cuando Stripe en producción esté autorizado,
validado y con la facturación/IVA revisados legalmente (`BETA.md` §11).

### 7.9 Mensaje de bienvenida (plantilla, no enviar)

> Hola [nombre], bienvenido/a a Brandium. Tu establecimiento [nombre del
> local] ya está creado.
>
> Primeros pasos: completa el onboarding (puedes pausarlo y seguir cuando
> quieras), añade tus primeros ingredientes con su coste y crea tus
> primeras recetas con precio de venta. Con tres recetas ya verás tu primer
> Food Cost real.
>
> Si te atascas, escríbenos a [canal de soporte] en [horario]. Nunca te
> pediremos tu contraseña ni datos de tarjeta.
>
> Gracias por confiar en Brandium.
> [Firma]

Variante beta: añadir «Formas parte de la beta privada: tu feedback nos
ayuda a mejorar. Te escribiremos una vez por semana para saber cómo va y
puedes salir de la beta cuando quieras escribiéndonos a [canal].» Solo si
esas condiciones son las aprobadas para la beta (`BETA.md` §1.4).

---

## 8. Estrategia para los primeros 10 clientes de pago

> Todo preparado y **sin ejecutar**: ningún contacto hasta que la app esté
> terminada, los bloqueos de `BETA.md` §11 estén resueltos y Mario lo
> autorice expresamente.

### 8.1 Orden de canales (de mayor a menor prioridad)

1. **Contacto directo y demo presencial**: visitar o llamar a
   establecimientos de un local (restaurantes, bares, cafeterías) y
   enseñar la demo en 15 minutos con su plato más vendido como ejemplo.
   Es el canal principal para los 10 primeros: la confianza se gana en
   persona y el feedback es inmediato.
2. **Contactos y recomendaciones**: red personal y profesional de Mario y,
   tras la beta, recomendación de los establecimientos beta que queden
   contentos (solo con su permiso para nombrarlos).
3. **Colaboraciones**: gestorías, asociaciones de hostelería y proveedores
   del sector como prescriptores. No hay ningún acuerdo hoy: no se afirma
   ninguna colaboración hasta que exista por escrito.
4. **Digital como apoyo**: redes de Brandium y página comercial (§7)
   refuerzan la credibilidad cuando alguien busca la marca tras un
   contacto directo. No es el canal principal para los 10 primeros ni se
   prometen resultados de captación digital.

### 8.2 Perfil objetivo y cualificación

- Un solo local, propietario accesible que decide, carta con platos de
  coste relevante.
- Dolor declarado: no sabe el coste por plato, precios sin revisar,
  compras/stock desordenados o cierre de mes a ciegas.
- Disposición a cargar datos reales en una sesión de onboarding.
- Descartar o pasar a lista de espera: multilocal (Grupo), necesidad
  imprescindible de OCR/CSV de ventas/informes programados o de
  una integración no demostrada.

Preguntas de cualificación: ¿cuántos locales tienes?, ¿cómo calculas hoy
el coste de un plato?, ¿quién más necesitaría entrar en la aplicación?,
¿qué te gustaría ver a final de mes que hoy no ves?

### 8.3 Recorrido hasta el pago

`contacto` → `demo` → `beta privada o prueba` → `onboarding acompañado` →
`activación` (definición en `BETA.md` §6.2) → `suscripción`.

- Plan a recomendar por encaje, no por presión: Profesional si quiere
  informes, notificaciones y Brandium AI o equipo de hasta 5; Esencial si
  es él solo o con una persona y solo necesita costes y finanzas.
- Sin descuentos ni condiciones especiales inventadas: cualquier oferta
  distinta de 49/79/99 € sin IVA necesita aprobación previa de Mario.
- Capacidad: no captar más establecimientos de los que se pueden acompañar
  en onboarding y soporte esa semana. Los 10 primeros valen por
  aprendizaje y referencias, no por velocidad.
- Registro de cada paso en el registro comercial (`BETA.md` §2), con
  estado y siguiente acción fechada. Si dice que no, se anota el motivo y
  no se insiste.

Objetivos internos (no promesas): completar 5–10 beta, convertir a los que
activen y encajen, y llegar a 10 de pago solo ampliando contacto directo
cuando onboarding y soporte estén controlados. Se mide conversión
demo→beta, beta→activación y activación→pago con numerador/denominador.

### 8.4 Guion de llamada (preparado, no realizar)

**Apertura y permiso (20 segundos)**

> Hola, soy [nombre], de Brandium. Te llamo porque estamos enseñando a
> algunos [bares/restaurantes/cafeterías] de la zona una herramienta para
> calcular cuánto cuesta cada plato de la carta. ¿Te pillo en buen momento
> para contártelo en un minuto?

Si no es buen momento: preguntar cuándo sí y anotarlo; no forzar.

**Problema y propuesta (40 segundos)**

> La mayoría pone precios a ojo y, cuando sube un ingrediente, no se entera
> de qué platos dejan de salir a cuenta. Brandium calcula el Food Cost de
> cada plato con tus costes y precios, y te muestra compras, stock y el
> resultado del mes en un panel. Sin prometerte ahorros: te enseña el
> número para que decidas tú.

**Cualificación breve**

> ¿Cuántos locales tienes? ¿Cómo calculas hoy el coste de un plato?

Si es multilocal: «El plan para varios locales está en lista de espera;
¿quieres que te avise cuando exista?» y se registra como lista de espera.

**Cierre a demo**

> ¿Te enseño en 15 minutos cómo quedaría con tu plato más vendido? Puedo
> pasarme [día] a [hora] o hacerlo por videollamada, como prefieras.

### 8.5 Plantillas de WhatsApp (preparadas, no enviar)

Solo para contactos que hayan facilitado su número para esto o con relación
previa; nada de envíos masivos. Si pide no recibir más mensajes, se para y
se anota.

**Primer mensaje tras un contacto previo**

> Hola [nombre], soy [nombre] de Brandium, hablamos [cuándo/dónde]. Como te
> comenté, Brandium calcula el coste de cada plato de tu carta con tus
> ingredientes y precios. ¿Te viene bien una demo de 15 minutos esta
> semana? Te enseño cómo quedaría con tu plato más vendido.

**Confirmación de demo**

> Perfecto, nos vemos el [día] a las [hora] en [lugar/videollamada]. Si
> puedes, ten a mano tu carta con precios y el coste aproximado de los
> ingredientes de tu plato más vendido. Sin compromiso.

**Seguimiento tras demo**

> Hola [nombre], gracias por tu tiempo ayer. Te dejo el resumen: plan
> [Esencial/Profesional], [49/79] €/mes sin IVA, con onboarding acompañado
> para cargar tus primeras recetas. ¿Quieres que lo pongamos en marcha
> [día] o prefieres pensarlo y te escribo el [día]?

### 8.6 Plantilla de correo (preparada, no enviar)

**Asunto:** ¿Sabes cuánto te cuesta tu plato más vendido?

> Hola [nombre]:
>
> Soy [nombre], de Brandium. Ayudamos a bares, cafeterías y restaurantes a
> ver el coste real de cada plato: introduces tus ingredientes con su
> coste de compra y tus recetas con su precio de venta, y Brandium calcula
> el Food Cost plato a plato, además de mostrarte compras, inventario y el
> resultado del mes.
>
> No prometemos ahorros: te damos el número para que decidas tus precios
> con datos.
>
> ¿Te apetece una demo de 15 minutos esta semana, en tu local o por
> videollamada? Te enseño cómo quedaría con tu plato más vendido.
>
> Un saludo,
> [nombre] · Brandium · [canal de contacto cuando exista]
>
> Si no quieres recibir más correos como este, responde «baja» y no te
> escribimos más.

### 8.7 Guion de demo comercial

El guion completo con tiempos está en §7.5. Versión de bolsillo:
pregunta de apertura → una receta con su Food Cost → compra/stock →
resultado del mes → aviso e informe → Brandium AI por reglas → resumen y
siguiente paso. Reglas: hablar de su plato, no de «funciones»; decir en
voz alta qué plan incluye cada cosa; reconocer sin rodeos lo que hoy no
hace.

### 8.8 Argumentario por dolor

| Dolor que expresa | Argumento honesto |
|---|---|
| «Pongo precios a ojo» | «Con tus ingredientes y precios ves el coste por plato y qué platos superan tu objetivo. Tú decides si tocas precio o receta.» |
| «Los proveedores suben precios y no me entero» | «Al registrar compras, el coste se actualiza y Brandium avisa de subidas y de platos sobre objetivo (Profesional).» |
| «No sé si el mes ha ido bien hasta que habla la gestoría» | «Finanzas y dashboard te dan tu resultado mensual con tus apuntes. No sustituye a la gestoría: es tu foto de gestión.» |
| «Tengo el stock en la cabeza» | «Inventario básico con alertas de stock bajo, en el mismo sitio que tus recetas.» |
| «Mi encargado necesita ver cosas, pero no todo» | «Usuarios con roles: cada uno entra con su cuenta y ve lo que le corresponde.» |
| «Quiero informes para revisar la carta» | «Cinco informes en CSV/PDF en Profesional: costes, inventario, compras, movimientos y resultado.» |

### 8.9 Objeciones y respuestas

**«Es caro.»**
«Son 49 €/mes sin IVA en Esencial y 79 € en Profesional. La pregunta es si
ver el coste de cada plato te ayuda a decidir precios con datos. Si quieres,
lo vemos con tu plato más vendido en la demo y juzgas tú.» Sin prometer que
«se paga solo».

**«No tengo tiempo de meter datos.»**
«El onboarding es acompañado y pausable. Empezamos por tus platos más
vendidos: con cinco ingredientes y tres recetas ya ves tu primer Food Cost.
El resto se añade poco a poco.»

**«Ya lo llevo en una hoja de cálculo.»**
«Perfecto, partimos de ahí: tus costes ya existen. La diferencia es que
recetas, compras, stock y resultado viven conectados y te avisa cuando un
plato se pasa de tu objetivo.»

**«Ya tengo gestoría / TPV.»**
«Brandium no los sustituye ni se integra hoy con ellos. Es la parte que
suelen no cubrir: el coste plato a plato y tu panel de gestión del mes.»

**«No sé qué es el Food Cost.»**
«Es qué porcentaje del precio de un plato se va en ingredientes. Te lo
enseño con un plato tuyo en dos minutos.»

**«¿Y si mi equipo ve lo que no debe?»**
«Cada persona entra con su cuenta y su rol; el propietario decide quién
entra y con qué permisos. Los datos de tu negocio están separados de los de
cualquier otro.»

**«Tengo dos locales.»**
«El plan Grupo para varios locales está en lista de espera hasta su
activación. Hoy no te lo puedo vender; si quieres, te apunto y te
aviso.»

**«¿La IA decide por mí?»**
«No. Brandium AI son reglas que revisan tus datos y te señalan qué mirar,
por ejemplo un plato sobre objetivo. Las decisiones son tuyas.»

**«¿Puedo cancelar?»**
«Sí, desde tu cuenta, con efecto al final del periodo pagado, y cancelar
no borra tus datos.» *(Solo cuando el cobro real esté operativo.)*

**«Llámame cuando esté terminado.»**
«Hecho. Te apunto y te aviso cuando esté listo para contratar, sin
compromiso.» Se registra el estado y no se insiste antes.

### 8.10 Seguimiento (preparado, no ejecutar)

Cadencia propuesta tras una demo con interés, siempre con permiso y
parando ante un no o una baja:

| Cuándo | Acción | Mensaje tipo |
|---|---|---|
| Mismo día | Resumen por el canal que prefiera | Plan recomendado, precio sin IVA y siguiente paso propuesto |
| +2–3 días | Resolver la duda que quedó | «¿Pudiste pensar lo de [duda concreta]? Si quieres lo vemos en 10 minutos.» |
| +7 días | Último toque de la secuencia | «Te dejo tranquilo/a: si más adelante quieres ver el coste de tus platos, aquí estamos.» |
| Sin respuesta tras la secuencia | Cerrar como `pausado` | No más mensajes hasta que él contacte o haya una novedad real que pidió conocer (p. ej. multilocal) |

Cada seguimiento se anota en el registro comercial con fecha, canal y
respuesta. Nada de secuencias automáticas masivas: los 10 primeros clientes
se ganan con contacto directo y demos, no con automatización de captación.

### 8.11 Checklist antes del primer contacto

- [ ] Bloqueos de `BETA.md` §11 resueltos (hosting/HTTPS, correo real,
      Stripe test validado y producción autorizada si se va a cobrar,
      revisión legal, datos de empresa, decisión del repo público).
- [ ] Canal de soporte creado y atendido; huecos [entre corchetes] de este
      documento sustituidos por datos reales.
- [ ] Duración de prueba y condiciones de contratación fijadas y revisadas.
- [ ] Registro comercial privado creado (`BETA.md` §2.3).
- [ ] Demo ensayada con datos de ejemplo marcados como demo.
- [ ] Autorización expresa de Mario para empezar a contactar.

Hasta marcar todo: **material preparado, cero envíos, cero contactos.**
