# Privacidad y protección de datos en Brandium (S6)

> **BORRADOR pendiente de revisión y aprobación jurídica — no constituye cumplimiento legal definitivo.**
>
> Documento interno de trabajo. Describe el estado real conocido del código (S0-S8, Sales, Importación Inteligente, informes programados, fianzas y multilocal fusionados en `main`; stock por local, informes por local y exportación completa en ramas apiladas sin fusionar a 21 dic 2026) y los borradores legales de `docs/legal/`. Implementar funciones de privacidad o redactar estos textos **no** significa que Brandium cumpla el RGPD: faltan la identidad legal completa, proveedores de producción contratados, plazos de conservación aprobados y validación jurídica. Versión documental legal: `2026-12-15-borrador-1`.

## 1. Contexto y alcance

Brandium es un SaaS financiero para hostelería (Kitchen/Food Cost, proveedores, compras, inventario, finanzas, informes y Brandium AI basada en reglas). Planes aprobados: Esencial 49 €/mes, Profesional 79 €/mes y Grupo 99 €/mes, sin IVA; anual = mensual × 12 (588/948/1.188 €/año sin IVA); Grupo en lista de espera hasta su activación (multilocal implementado, ver MULTILOCAL.md).

Estado técnico relevante:

- PostgreSQL multi-tenant (shared database/shared schema) con `tenant_id`, RLS + FORCE en tablas de empresa, FK compuestas y rol de aplicación sin `BYPASSRLS`; SQLite/memoria con el mismo modelo sin RLS para desarrollo/demo.
- Roles por empresa: `owner` / `admin` / `manager` / `employee`, validados en servidor.
- Autenticación propia: Argon2id, verificación de correo, recuperación con tokens de un solo uso hasheados, sesiones con cookie `HttpOnly` + `SameSite=Strict` y cookie CSRF double-submit, límites persistentes.
- Sin analítica, sin publicidad y sin cookies no esenciales. `sessionStorage` solo para avisos transitorios de la pestaña.
- Stripe Billing implementado **solo en modo test**, sin claves reales y sin cobros; una clave `sk_live_` impide arrancar.
- Correo transaccional **no configurado**: interfaz preparada para Resend o Postmark por variables de entorno; sin credenciales no se envía correo real.
- Hosting y PostgreSQL gestionado **aún no contratados**.
- Repositorio GitHub **público**, con decisión sobre su visibilidad pendiente.

Documentos relacionados: `docs/AUTH.md`, `docs/BILLING.md`, `docs/MULTITENANT.md`, `docs/POSTGRES.md`, `docs/EXPERIENCE.md` y los borradores de `docs/legal/`.

## 2. Inventario de datos personales

Clasificación orientativa: **sensibilidad** = daño potencial si se expone (no equivale a categorías especiales del art. 9 RGPD, que Brandium no trata por diseño); **necesidad** = imprescindible para la función, necesaria para seguridad/facturación, u opcional según lo que introduzca la empresa.

| # | Dato | Dónde vive | Finalidad | Sensibilidad | Necesidad | Conservación actual / propuesta |
|---|---|---|---|---|---|---|
| 1 | Nombre de usuario | `users` | Cuenta, perfil, actividad | Media | Imprescindible | Mientras exista la cuenta; [PENDIENTE: plazo tras baja/cierre] |
| 2 | Correo de usuario (único) | `users` | Login, verificación, recuperación, invitaciones, antiabuso de prueba (hash) | Alta (identificador y vector de phishing) | Imprescindible | Mientras exista la cuenta; [PENDIENTE: plazo tras baja] |
| 3 | Hash de contraseña Argon2id (o scrypt heredado hasta re-hash) | `users` | Autenticación; nunca contraseña en claro | Alta | Imprescindible | Mientras exista la cuenta; se sustituye al cambiarla |
| 4 | Estado de verificación de correo y fechas de cuenta | `users` | Control de acceso | Baja | Imprescindible | Mientras exista la cuenta; [PENDIENTE: purga de cuentas sin verificar antiguas — hoy no existe] |
| 5 | Sesiones: hash SHA-256 del token, usuario, empresa activa, caducidades | `sessions` | Mantener sesión y tenant activo | Alta (equivale a credencial si se filtrara el token, no el hash) | Imprescindible | Inactividad 12 h, máxima 7 días; revocación al salir/cambiar contraseña/desactivar |
| 6 | Tokens de correo (verificación/recuperación): hash SHA-256, finalidad, caducidad, uso | `auth_tokens` | Verificar correo y restablecer contraseña | Alta | Imprescindible | Verificación 24 h; recuperación 1 h; un solo uso; [PENDIENTE: purga de tokens caducados/usados] |
| 7 | Eventos antiabuso: clave hasheada SHA-256 (correo+IP o IP) y fecha, sin correo ni IP en claro | `auth_events` | Rate-limit de login/registro/verificación/recuperación | Media (seudonimizado, no anónimo) | Necesaria (seguridad) | Purga de >24 h en flujos de registro/reenvío/recuperación |
| 8 | IP en memoria durante la petición; correo introducido en el detalle de auditoría de login fallido | Memoria / `audit_log` | Rate-limit, auditoría de acceso fallido | Media-alta | Necesaria (seguridad) | IP no persistida como tal; detalle de auditoría según plazo del punto 14 |
| 9 | Empresas (`tenants`): nombre comercial, razón social opcional, estado, configuración | `tenants`, `settings` | Espacio de trabajo y ajustes | Media (puede identificar a un autónomo) | Imprescindible | Mientras exista la empresa; cierre = suspensión sin borrado; [PENDIENTE: plazo de eliminación] |
| 10 | Ajustes del negocio: razón social, NIF, dirección, teléfono, correo, tipo de establecimiento, país, moneda, zona horaria, empleados/locales, régimen fiscal, objetivos | `settings` (clave-valor por empresa, con RLS) | Configuración, onboarding, informes | Media; alta si es de una persona física | Parte imprescindible, parte opcional (onboarding saltable) | Mientras exista la empresa; [PENDIENTE: plazo tras cierre] |
| 11 | Membresías: usuario, empresa, rol, estado | `memberships` | Permisos por empresa | Media | Imprescindible | Mientras dure la relación usuario-empresa; [PENDIENTE: histórico tras retirar miembro] |
| 12 | Invitaciones: correo invitado, empresa, rol, caducidad 7 días, hash del token | `invitations` | Invitar personal/colaboradores | Media-alta (correo de terceros que aún no son usuarios) | Necesaria | Caducan a los 7 días; [PENDIENTE: purga de invitaciones caducadas/revocadas/aceptadas] |
| 13 | Proveedores y contactos: nombre, persona de contacto, teléfono, correo, dirección, NIF, condiciones | `suppliers` y relacionados | Compras, ingredientes, costes | Media; alta si es persona física | Opcional según la empresa; necesaria si usa compras | Mientras la empresa los mantenga; [PENDIENTE: borrado/anonimización al eliminar proveedor con histórico] |
| 14 | Auditoría de actividad por empresa (quién hizo qué y cuándo; inmutable por trigger) | `audit_log` | Trazabilidad interna y seguridad | Media-alta (actividad de empleados) | Necesaria (seguridad/rendición de cuentas) | [PENDIENTE: plazo definido; hoy sin purga programada] |
| 15 | Ingredientes, recetas y líneas, precios e histórico de precios | `ingredients`, `recipes`, `recipe_lines`, `ingredient_price_history` | Food Cost y cocina | Baja en sí; media como secreto comercial del restaurante | Imprescindible para Kitchen | Mientras la empresa los mantenga |
| 16 | Compras y líneas, documentos, inventario y movimientos | `purchases`, `purchase_lines`, `inventory_movements` | Compras, stock, costes | Media (datos económicos; pueden vincularse a proveedor persona física) | Imprescindible para compras/inventario | Mientras la empresa los mantenga; [PENDIENTE: relación con obligación fiscal del restaurante, que es del restaurante] |
| 17 | Apuntes financieros: ingresos/gastos, categorías, importes, fechas, notas en campos libres | `finance_entries` | Finanzas e informes | Alta como información económica del negocio; media como dato personal si identifica a alguien | Imprescindible para Finanzas | Mientras la empresa los mantenga; campos libres = riesgo de datos personales no previstos |
| 18 | Notificaciones internas: tipo, texto generado desde hechos del espacio, leído/no leído, clave de deduplicación | `notifications` | Avisos operativos y de suscripción | Media | Necesaria según plan | [PENDIENTE: plazo de purga de notificaciones leídas/antiguas] |
| 19 | Facturación sincronizada: cliente Stripe, suscripción, plan, estado, periodo, prueba, cancelación, facturas, importes, marca y últimos 4 dígitos | `billing_customers`, `subscriptions`, `payment_records`, `billing_trials`, `subscription_events` | Suscripción, renovaciones, límites, facturas | Alta (económica; sin datos completos de tarjeta) | Necesaria para cobrar; hoy solo test/sin cobros | Plazos fiscales/contables cuando haya cobros reales: [PENDIENTE: confirmar con asesoría] |
| 20 | Hash de correo para antiabuso de prueba gratuita | `billing_trials` | Una prueba por empresa y por correo | Media (seudonimizado) | Necesaria si hay prueba | [PENDIENTE: plazo tras fin de prueba] |
| 21 | Aceptaciones de documentos legales: usuario, empresa, documento, versión, fecha, método, evidencia técnica disponible | `legal_acceptances` | Acreditar qué versión aceptó cada usuario/empresa | Media | Necesaria (rendición de cuentas) | [PENDIENTE: plazo ligado a la relación y a prescripción] |
| 22 | Solicitudes de derechos e incidentes de seguridad registrados | `privacy_requests`, `privacy_request_events`, `security_incidents` | Atender derechos y gestionar brechas | Alta (pueden contener la solicitud y datos del incidente) | Necesaria (obligación legal) | [PENDIENTE: plazo definido] |
| 23 | Preferencias de cookies no esenciales | `cookie_consents` | Recordar elección si algún día hay cookies no esenciales | Baja | Opcional; hoy sin efecto porque no hay cookies no esenciales | [PENDIENTE: duración y dónde se guarda] |
| 24 | Logs del servidor e infraestructura | Consola/proveedor futuro | Operación, errores, seguridad | Media-alta si contienen correos, tokens o payloads (diseño: no deben) | Necesaria | [PENDIENTE: proveedor, retención y revisión de que no se filtran secretos/datos] |
| 25 | Copias de seguridad | Infraestructura futura (`pg_dump`/proveedor); copia SQLite completa solo con una empresa | Recuperación ante desastre | Alta (copia íntegra) | Necesaria en producción | [PENDIENTE: frecuencia, cifrado, retención y purga tras eliminación] |
| 26 | Datos de la demo en memoria | `demo/` en el navegador | Demostración sin datos reales | Baja si son ficticios | Opcional | Viven en la pestaña; no deben mezclarse con datos reales |
| 27 | Locales: nombre, dirección, principal/activo, provincia (código INE, opcional) | `locations` | Multilocal: asignar registros y stock a cada local | Media (dirección del negocio; alta si es domicilio de autónomo) | Necesaria si hay varios locales | Mientras la empresa los mantenga |
| 28 | Ventas: producto, cantidad, precio, IVA, descuento, coste histórico, notas, origen/TPV, borrado suave, correspondencias e historial de cambios | `sales`, `sale_product_mappings`, `sale_history` | Rentabilidad por plato y ventas reales | Media-alta (económica; campos libres) | Necesaria si usa Sales | Mientras la empresa los mantenga; borrado suave conserva trazabilidad [PENDIENTE: purga] |
| 29 | Fianzas: concepto, contraparte (texto libre y vínculo a proveedor), importe, fechas, estado, devoluciones y eventos | `deposits` | Control de depósitos recuperables (no es gasto ni ingreso) | Media-alta (económica; contraparte puede ser persona física) | Opcional según la empresa | Mientras la empresa los mantenga |
| 30 | Informes programados: informe, formato, frecuencia, zona horaria, destinatarios (correos), local; historial con metadatos y snapshot del informe generado | `report_schedules`, `report_runs` | Generar/enviar informes periódicos | Media-alta (correos de destinatarios + snapshot económico) | Opcional (Profesional/Grupo) | [PENDIENTE: purga del historial/snapshots] |
| 31 | Importación Inteligente: trabajos (fichero, huella SHA-256, recuentos), trazabilidad antes/después, catálogo de productos, mapeos de columnas, borradores de factura (metadatos y extracción; la imagen no se persiste; OCR no configurado) | `import_jobs`, `import_job_items`, `product_catalog`, `import_column_mappings`, `invoice_drafts` | Importar datos del negocio con reversión | Media-alta (puede contener NIF de proveedor y datos económicos) | Opcional según la empresa | [PENDIENTE: purga de trabajos/borradores antiguos] |
| 32 | Feedback de la beta privada: autor, tipo, módulo, severidad, título/detalle, satisfacción, resolución | `beta_feedback` | Mejorar el producto con pilotos | Media (opiniones de usuarios identificados) | Opcional | [PENDIENTE: plazo tras la beta] |
| 33 | Stock por local: existencias y mínimo de cada ingrediente en cada local | `ingredient_location_stock` | Alertas de stock por local | Baja; media como secreto comercial | Imprescindible para inventario multilocal | Mientras la empresa los mantenga |
| 34 | Directorio de proveedores (Descubrir): ficha global con nombre, descripción, persona de contacto, teléfono, correo, web, categorías/provincias de reparto, pedido mínimo y entrega; internos: NIF, fecha/nota del permiso y quién verificó | `supplier_directory_entries`, `supplier_directory_categories`, `supplier_directory_provinces` | Que los locales descubran proveedores verificados y los añadan a su catálogo | Media; alta si el contacto es persona física | Opcional; solo con permiso registrado del proveedor (sin permiso no se publica) | Mientras la ficha esté verificada; al retirar el permiso se retira la ficha [PENDIENTE: plazo de borrado tras retirada y revisión jurídica] |
| 35 | Propuestas de proveedores para Descubrir: nombre, categoría, provincia, contacto y notas, con estado de revisión | `supplier_directory_suggestions` | Revisar qué proveedores faltan en el directorio | Media (puede contener contacto de un tercero) | Opcional según la empresa | Mientras la empresa las mantenga [PENDIENTE: purga de propuestas rechazadas/antiguas] |

Notas de minimización ya aplicadas: contraseñas y tokens solo como hash; `auth_events` sin correo/IP en claro; tarjeta completa nunca en Brandium; sin analítica ni publicidad; onboarding con campos opcionales y saltable; notificaciones solo desde hechos reales del espacio; ayuda sin inventar canales de soporte.

Riesgos de minimización pendientes: campos libres (notas financieras, nombres) pueden contener datos personales no previstos; la auditoría y las notificaciones no tienen purga definida; no hay purga de cuentas sin verificar, invitaciones caducadas ni tokens caducados; el detalle de auditoría de login fallido guarda el correo introducido (revisar si basta hashearlo o acortarlo).

## 3. Responsable, encargados y subencargados

| Papel | Quién | Para qué datos | Observaciones |
|---|---|---|---|
| Responsable | Titular de Brandium [PENDIENTE: identidad legal completa] | Cuentas, autenticación, seguridad, suscripción/facturación, aceptaciones, solicitudes de derechos, comunicaciones transaccionales | Decide finalidades y medios de esos tratamientos |
| Responsable | Cada empresa cliente (restaurante) | Datos que introduce en su espacio: contactos de proveedores, datos de su personal si los registra, su información económica | Debe tener base jurídica propia e informar a sus interesados |
| Encargado | Brandium | Datos del espacio de cada empresa, solo por instrucciones documentadas | Contrato en `docs/legal/CONTRATO_ENCARGADO_TRATAMIENTO.md` (borrador) |
| Subencargado (futuro) | Hosting de la aplicación | Todos los datos del servicio | No contratado: [PENDIENTE] |
| Subencargado (futuro) | PostgreSQL gestionado y copias | Todos los datos del servicio | No contratado: [PENDIENTE] |
| Subencargado (futuro) | Resend o Postmark u otro correo transaccional | Correo/nombre destinatario, enlaces de verificación/recuperación | No configurado; interfaz preparada sin envío real |
| Encargado y/o responsable independiente (a confirmar) | Stripe | Cliente, suscripción, facturas, método de pago | Solo modo test, sin claves reales ni cobros; [PENDIENTE: DPA y papel exacto] |
| No es subencargado de producción (revisar) | GitHub | Código fuente del repositorio, hoy público | Sin datos de clientes ni secretos por diseño; [PENDIENTE: decidir visibilidad y escanear historial] |

Regla práctica: si un dato existe porque Brandium lo necesita para vender y proteger el SaaS, Brandium es responsable. Si existe porque el restaurante lo metió en su espacio para gestionar su negocio, el restaurante es responsable y Brandium encargado. Los datos de usuarios autorizados son mixtos: la cuenta global es responsabilidad de Brandium; su actividad dentro del espacio de una empresa interesa también a esa empresa como responsable de su organización interna.

## 4. Registro de actividades de tratamiento (art. 30 RGPD)

Borrador interno de registro. [PENDIENTE: confirmar si aplica la exención del art. 30.5 —no debe asumirse: el tratamiento no es ocasional y puede implicar riesgos— y completar responsable/DPO y medidas definitivas.]

### 4.1 Actividades como responsable

| Actividad | Finalidad | Categorías de datos e interesados | Base jurídica orientativa | Destinatarios | Transferencias | Conservación | Medidas |
|---|---|---|---|---|---|---|---|
| Cuentas y autenticación | Registro, verificación, login, recuperación, perfil, sesiones | Nombre, correo, hash de contraseña, sesiones/tokens hasheados; usuarios e invitados | Contrato 6.1.b; seguridad 6.1.f | Hosting/BD futuros; correo futuro | [PENDIENTE por proveedor] | Cuenta activa; sesiones 12 h/7 días; tokens 24 h/1 h | Argon2id, hashes SHA-256, cookies HttpOnly/SameSite=Strict, CSRF, rate-limit |
| Empresas, membresías e invitaciones | Crear espacios, asignar roles, invitar personal | Empresa, ajustes, membresías, correo invitado; usuarios e invitados | Contrato 6.1.b; interés legítimo de la empresa | Hosting/BD futuros | [PENDIENTE] | Relación activa; invitaciones 7 días | RLS+FORCE, permisos por rol, tokens hasheados |
| Seguridad y auditoría | Prevenir abusos, investigar incidentes, trazabilidad | `auth_events` hasheados, IP en memoria, auditoría, correo en detalle de login fallido; usuarios y atacantes potenciales | Interés legítimo 6.1.f; obligación legal en su caso | Hosting/BD futuros | [PENDIENTE] | `auth_events` >24 h purgados en flujos; auditoría [PENDIENTE] | Claves hasheadas, inmutabilidad de auditoría, límites persistentes |
| Suscripción y facturación | Planes, prueba, renovaciones, pagos, facturas, límites | Cliente Stripe, suscripción, facturas, marca/últimos 4 dígitos; empresas clientes y sus representantes | Contrato 6.1.b; obligación fiscal/contable 6.1.c | Stripe (hoy solo test) | [PENDIENTE: verificar Stripe] | Plazos fiscales [PENDIENTE]; hoy sin cobros reales | Webhooks firmados e idempotentes, sin tarjeta completa, precios desde servidor |
| Comunicaciones transaccionales y notificaciones | Verificación, recuperación, avisos de suscripción/servicio | Correo, nombre, contenido del aviso; usuarios | Contrato 6.1.b; interés legítimo | Correo futuro; notificaciones internas | [PENDIENTE] | [PENDIENTE: purga de notificaciones] | Sin proveedor configurado hoy; sin marketing por diseño |
| Derechos, aceptaciones e incidentes | Atender derechos, acreditar versiones aceptadas, gestionar brechas | Solicitudes, aceptaciones, registros de incidentes; solicitantes y afectados | Obligación legal 6.1.c; interés legítimo | Autoridad de control si procede | No previstas | [PENDIENTE] | Registro versionado; procedimiento de brechas 72 h (sección 8) |

### 4.2 Actividades como encargado (por cuenta de cada empresa cliente)

| Actividad | Finalidad (instrucción del cliente) | Categorías de datos e interesados | Base jurídica | Destinatarios/subencargados | Transferencias | Conservación | Medidas |
|---|---|---|---|---|---|---|---|
| Alojamiento y operación del espacio de trabajo | Kitchen/Food Cost, proveedores, compras, inventario, finanzas, informes, Brandium AI por reglas, notificaciones operativas | Contactos de proveedores, personal registrado por la empresa, datos económicos y de actividad; interesados definidos por cada cliente | La del responsable (cliente); Brandium actúa por contrato art. 28 | Hosting/BD futuros; correo futuro solo si aplica | [PENDIENTE por proveedor] | Según instrucciones del cliente y cláusula de devolución/supresión del DPA; copias [PENDIENTE] | Multi-tenant RLS+FORCE, FK compuestas, roles, consultas parametrizadas, auditoría por empresa |

## 5. Inventario de proveedores reales

| Proveedor | Función | Estado real hoy | Datos que recibiría | Contrato/DPA | Transferencia internacional | Acción antes de producción |
|---|---|---|---|---|---|---|
| Stripe | Billing, Checkout, portal, facturas | Integración en código, **solo modo test, sin claves (ni de test en el entorno descrito) y sin cobros**; clave live bloqueada | Cliente, suscripción, facturas, método de pago | [PENDIENTE: cuenta real, aceptación de condiciones y DPA] | [PENDIENTE: verificar entidades, ubicación y garantías] | Decidir activación, precios test→live, IVA/facturación legal, papel responsable/encargado |
| Resend | Correo transaccional (opción A) | Implementación HTTP preparada, **sin credenciales, sin envío real** | Correo/nombre, enlaces con token | [PENDIENTE] | [PENDIENTE] | Elegir proveedor, dominio SPF/DKIM, DPA, retención de logs de correo |
| Postmark | Correo transaccional (opción B) | Implementación HTTP preparada, **sin credenciales, sin envío real** | Correo/nombre, enlaces con token | [PENDIENTE] | [PENDIENTE] | Igual que Resend; no contratar ambos sin necesidad |
| Hosting aplicación | Ejecutar el monolito Node tras proxy HTTPS | **No contratado** | Todos los datos en tránsito y logs | [PENDIENTE] | [PENDIENTE: región] | Elegir región UE preferente, TLS, logs, parches, acceso administrativo |
| PostgreSQL gestionado | Base de datos y copias | **No contratado** | Todos los datos del servicio | [PENDIENTE] | [PENDIENTE: región] | Cifrado, copias/retención, restauración probada, rol sin BYPASSRLS |
| GitHub | Repositorio y CI | Repositorio **público**; decisión pendiente | Código; posibles metadatos de contribuidores | Condiciones de GitHub según cuenta | Servicio global: [PENDIENTE: revisar] | Decidir público/privado, escanear secretos y datos personales en historial, proteger ramas |
| Analítica/publicidad/soporte externo | — | **No usados** | — | — | — | No añadir sin actualizar política, cookies, DPA y registro |

Ningún proveedor futuro debe figurar como contratado en textos públicos hasta que lo esté de verdad y su DPA esté aceptado.

## 6. Evaluación de riesgos, EIPD y DPO

### Riesgos principales

| Riesgo | Impacto | Probabilidad hoy | Mitigaciones existentes | Residual / pendiente |
|---|---|---|---|---|
| Acceso cruzado entre empresas (fuga multi-tenant) | Muy alto: datos económicos de otro restaurante | Baja por diseño, impacto crítico si ocurre | Contexto tenant validado, consultas por `tenant_id`, RLS+FORCE, FK compuestas, rol sin BYPASSRLS, tests de aislamiento | Mantener tests en cada cambio; revisar rutas nuevas; SQLite/demo sin RLS no deben usarse con datos reales multi-empresa |
| Robo de credenciales / secuestro de sesión | Alto | Media (amenaza común) | Argon2id, rate-limit, rotación y revocación de sesiones, cookie HttpOnly/SameSite=Strict, CSRF+Origin, 2FA TOTP voluntario por usuario (secreto cifrado AES-256-GCM con clave en el entorno, códigos de recuperación hasheados) | El 2FA no es obligatorio por rol/empresa todavía; valorar exigirlo a owner/admin; alertas de acceso anómalo |
| Exposición por hosting/BD mal configurados | Muy alto | Desconocida: aún no contratado | Producción exige almacenamiento explícito y rol sin BYPASSRLS; `Secure` siempre en producción | Contratar con región, cifrado, copias y accesos mínimos; no exponer puerto sin proxy HTTPS |
| Filtración en copias de seguridad o exportación | Alto | Media | Copia SQLite multi-empresa bloqueada en la app; copias PG de infraestructura | Definir cifrado, retención, acceso y restauración; exportación solo a roles autorizados |
| Correo transaccional con enlaces sensibles | Medio-alto | Baja hoy (sin envío) | Tokens hasheados, un solo uso, caducidad corta, respuestas genéricas | Al activar proveedor: SPF/DKIM/DMARC, retención de logs, no registrar tokens |
| Datos personales inesperados en campos libres | Medio | Media | Diseño sin categorías especiales; campos estructurados | Avisos en UI, formación al cliente, revisión si aparece un uso nuevo |
| Auditoría de empleados desproporcionada | Medio | Media | Auditoría por empresa con permiso `audit:read`; inmutable | Plazo de conservación, información a empleados por el cliente, acceso mínimo |
| Repositorio público con secretos/datos en historial | Alto si existieran | Desconocida | Escaneo de secretos propio y mínimo en CI; secretos por entorno | Decidir visibilidad; escanear historial completo; rotar cualquier secreto expuesto |
| Dependencia de Stripe/correo y transferencias | Medio | Media al activar | Sin claves reales hoy; webhooks firmados; interfaz de correo intercambiable | DPA, transferencias y subencargados antes de activar |
| Pérdida de datos sin copias probadas | Alto | Desconocida | Copias previstas de infraestructura | Política de copias y prueba de restauración antes de clientes reales |

### ¿Hace falta EIPD (art. 35 RGPD)?

Valoración provisional, pendiente de validación jurídica: Brandium no trata por diseño categorías especiales, no hace observación sistemática a gran escala de zonas públicas, no perfila con efectos jurídicos y no usa decisiones automatizadas con efectos similares (Brandium AI es un asistente por reglas sobre datos del propio negocio, sin LLM). Con clientes pequeños y datos económicos/contactos, **no parece obligatoria una EIPD por los supuestos claros del art. 35.3**, pero debe reevaluarse si crece la escala, se añade analítica/perfilado, OCR de documentos, datos de empleados a gran escala, IA generativa con datos de clientes o cualquier tratamiento de la lista de la AEPD. Aunque no sea obligatoria, esta sección sirve como evaluación de riesgos inicial y debe revisarse antes del lanzamiento y ante cambios relevantes.

### ¿Hace falta DPO (arts. 37-39 RGPD y 34-36 LOPDGDD)?

Valoración provisional, pendiente de validación jurídica: no parece que la actividad principal consista en observación habitual y sistemática a gran escala ni en tratamiento a gran escala de categorías especiales. Aun así, debe confirmarse con la escala real prevista y con la lista de la LOPDGDD. Si no se designa DPO, conviene nombrar al menos un responsable interno de privacidad y un correo de contacto, sin llamarlo DPO si no cumple los requisitos formales. [PENDIENTE: decisión DPO sí/no, identidad y comunicación a la AEPD si procede.]

## 7. Seguridad técnica (resumen verificable)

- **Autenticación:** Argon2id (m=65536, t=3, p=4, sal aleatoria); scrypt heredado verifica y se re-hashea; contraseña mínima 10 y máxima 200, sin contener el correo ni ser repetitiva; hash de relleno para usuario inexistente (timing). **2FA TOTP** voluntario: secreto solo cifrado en reposo (AES-256-GCM, clave `BRANDIUM_2FA_ENCRYPTION_KEY` en el entorno, nunca en la BD ni en la exportación), códigos de recuperación de un solo uso solo hasheados, anti-replay y límites de intentos; activar/desactivar cierra las demás sesiones (detalle en `docs/AUTH.md`).
- **Sesiones y tokens:** token aleatorio de 32 bytes, solo SHA-256 en BD; inactividad 12 h, absoluta 7 días; rotación al entrar y al cambiar contraseña; revocación individual/total; cambio de rol/desactivación cierra sesiones; tokens de correo un solo uso (verificación 24 h, recuperación 1 h) retirados de la URL tras capturarlos.
- **Cookies/CSRF:** `brandium_session` HttpOnly + SameSite=Strict; `brandium_csrf` double-submit legible por JS a propósito; `Secure` siempre en producción; cabecera `x-csrf-token` en mutaciones autenticadas con comparación en tiempo constante; comprobación de `Origin`.
- **Aislamiento:** tenant revalidado contra membresías en cada petición; modo estricto sin contexto = error; id de otra empresa = no encontrado; RLS+FORCE con `set_config('app.tenant_id', …, true)` por transacción; FK compuestas; empresa suspendida bloquea acceso salvo cambio de empresa y logout.
- **Permisos:** owner/admin/manager/employee con permisos explícitos en servidor; facturación de escritura solo owner/admin; siempre al menos un propietario activo.
- **Antiabuso:** límites persistentes en `auth_events` con claves hasheadas (login fallido 5 por correo+IP y 20 por IP en 15 min; registro/reenvío/recuperación con límites por hora); respuestas genéricas en recuperación/reenvío.
- **Datos y SQL:** consultas parametrizadas; identificadores no UUID tratados como inexistentes; importes `NUMERIC` sin escala leídos como texto; auditoría e inventario inmutables por trigger en PostgreSQL.
- **Pagos:** secretos solo en servidor por entorno; precios desde configuración/Stripe, nunca del cliente; webhooks con firma verificada sobre cuerpo crudo, idempotencia por id de evento y protección frente a eventos fuera de orden; eventos `livemode` ignorados en modo test.
- **Cabeceras y frontend:** CSP restrictiva, `X-Frame-Options: DENY`, `nosniff`; sin tokens en `localStorage`/`sessionStorage`.
- **Secretos:** variables de entorno; escaneo propio mínimo en CI; [PENDIENTE: escáner dedicado e historial, gestor de secretos del hosting].

Limitaciones conocidas que afectan a privacidad/seguridad: 2FA voluntario, no obligatorio por rol, y sin clave de cifrado configurada no se puede activar; sin proveedor de correo no hay verificación/recuperación reales; IP tras proxy requiere configuración de confianza en `X-Forwarded-For` solo si el proxy es el único que puede conectar; double-submit no protege frente a subdominio comprometido que escriba cookies del dominio padre; canal lateral de tiempo en reenvío/recuperación con envío real; registro sin transacción única cuenta/empresa/membresía; copia SQLite completa bloqueada con varias empresas.

## 8. Procedimiento de brechas de seguridad

Objetivo: detectar, contener, evaluar y, cuando proceda, notificar a la autoridad de control en **72 horas** desde que se tenga conocimiento (art. 33 RGPD) y avisar a los restaurantes afectados sin demora indebida para que cumplan sus obligaciones como responsables.

1. **Detección y registro inmediato.** Quien detecte un incidente (acceso cruzado, credenciales expuestas, pérdida de copias, proveedor comprometido, etc.) lo registra con fecha/hora de detección, descripción, sistemas y datos posiblemente afectados, y avisa al responsable interno de privacidad [PENDIENTE: persona y canal urgente]. No borrar evidencias.
2. **Contención.** Revocar sesiones/tokens afectados, desactivar accesos, aislar el servicio o la empresa afectada, rotar secretos expuestos y preservar logs. La contención no debe destruir la evidencia necesaria para evaluar el alcance.
3. **Evaluación.** Determinar si hay violación de datos personales (confidencialidad, integridad o disponibilidad), categorías y volumen aproximado, interesados y empresas afectadas, si los datos estaban cifrados/hasheados de forma que resulten ininteligibles, y riesgo para derechos y libertades (probabilidad × gravedad).
4. **Decisión de notificación a la AEPD.** Si es probable que entrañe riesgo, notificar a la Agencia Española de Protección de Datos **sin dilación indebida y a más tardar en 72 horas** desde el conocimiento; si se supera, explicar los motivos del retraso. La notificación puede hacerse por fases si falta información. Si se decide no notificar por improbable riesgo, documentar los motivos.
5. **Aviso a restaurantes clientes.** Cuando la brecha afecte a datos tratados por cuenta de una empresa, avisarle **sin demora indebida** tras conocerla, con la información disponible por fases: naturaleza, categorías y volumen aproximado, consecuencias probables, medidas adoptadas/propuestas y contacto. No esperar a tener el informe final si eso retrasa su plazo de 72 horas.
6. **Comunicación a interesados.** Si el riesgo es alto, el responsable correspondiente comunicará a los afectados en lenguaje claro, salvo excepciones del art. 34.3. Brandium asistirá a los restaurantes y comunicará directamente cuando sea responsable de los datos afectados.
7. **Proveedores.** Exigir a hosting, correo o Stripe su notificación sin demora indebida según su DPA y recoger su información para la evaluación. [PENDIENTE: cláusulas y contactos de incidentes por proveedor.]
8. **Cierre y aprendizaje.** Documentar cronología, causa raíz, medidas correctivas, notificaciones realizadas y decisiones de no notificar; actualizar riesgos, medidas y, si procede, EIPD y textos legales. Conservar el registro de brechas aunque no se notifiquen.

Plantilla mínima de registro: id, detección, conocimiento confirmado, descripción, sistemas, empresas/interesados, categorías/volumen, contención, evaluación de riesgo, decisión AEPD y hora, avisos a clientes/interesados, proveedores implicados, causa raíz, correctivas, cierre.

## 9. Procedimiento de derechos, exportación y eliminación

Plazo general de respuesta: **un mes** desde la recepción, ampliable dos meses más en casos complejos informando dentro del primer mes (art. 12.3 RGPD). Canal: [PENDIENTE: correo de privacidad] y centro de privacidad de la aplicación cuando esté disponible.

1. **Recepción y registro.** Anotar fecha, solicitante, derecho ejercido (acceso, rectificación, supresión, limitación, portabilidad, oposición, retirada de consentimiento), empresa afectada y canal. Acusar recibo si el canal lo permite.
2. **Verificación de identidad proporcionada.** Si la solicitud viene de una sesión autenticada, suele bastar. Fuera de la aplicación, pedir solo lo necesario para confirmar identidad y relación con la cuenta/empresa; no exigir copia de DNI por defecto.
3. **Clasificar responsable vs encargado.** Si los datos son de cuenta/suscripción/seguridad, responde Brandium como responsable. Si fueron introducidos por un restaurante en su espacio, se traslada la solicitud a ese restaurante sin demora y se le asiste como encargado; se informa al solicitante de ese traslado.
4. **Búsqueda y revisión.** Localizar datos en cuenta, membresías, invitaciones, auditoría, notificaciones, facturación, aceptaciones y espacio de empresa según el caso. Revisar datos de terceros antes de entregar una copia para no vulnerar sus derechos.
5. **Respuesta según derecho.**
   - *Acceso:* confirmar tratamiento y entregar copia e información de los arts. 13/14 y 15 en formato comprensible.
   - *Rectificación:* corregir datos inexactos (nombre editable en Mi cuenta; otros datos por los flujos del servicio o asistencia) y completar los incompletos cuando proceda.
   - *Supresión:* eliminar o anonimizar cuando proceda; ver retención legal y copias abajo.
   - *Limitación:* marcar/bloquear el tratamiento mientras se resuelve exactitud, oposición o reclamación.
   - *Portabilidad:* entregar en formato estructurado, de uso común y lectura mecánica los datos facilitados por el interesado tratados por consentimiento o contrato y por medios automatizados, cuando proceda. La exportación de empresa (punto 6) cubre el alcance técnico por empresa; [PENDIENTE: exportación por usuario individual y validación jurídica de qué entra en portabilidad frente a acceso].
   - *Oposición / retirada de consentimiento:* cesar el tratamiento afectado salvo motivos legítimos imperiosos u obligación legal; hoy no hay marketing ni cookies no esenciales a los que oponerse.
6. **Exportación de empresa (implementada; rama `feat/exportacion-rgpd-completa`, apilada sin fusionar a 21 dic 2026).** Solo owner/admin (permiso `privacy:export`), limitada a la empresa activa (RLS en PostgreSQL) y registrada en auditoría. Formatos: JSON completo, ZIP (JSON + un CSV por sección + LEEME) y CSV por sección (`GET /api/privacy/export?format=json|zip|csv&section=…`). Incluye: empresa y ajustes; usuarios miembros con datos de cuenta (sin hash), invitaciones (sin token), locales; ingredientes e histórico de precios, recetas, proveedores, stock por local, movimientos de inventario, compras y finanzas; ventas (incluidos borrados suaves), correspondencias e historial; fianzas con eventos y su vínculo a proveedor (`supplierId` en JSON y CSV); propuestas de proveedores para Descubrir y el `directoryEntryId` de las copias añadidas desde el directorio (el directorio global en sí no se exporta: no es dato de la empresa); programaciones de informes e historial con metadatos (informe, formato, local, destinatarios, fechas, estado); Importación Inteligente (trabajos, trazabilidad, catálogo, mapeos, borradores de factura); feedback beta; notificaciones; privacidad (aceptaciones, solicitudes y eventos, decisiones de cookies, incidentes); facturación sincronizada (cliente, suscripción, pagos, prueba sin hash de correo, eventos de webhook solo de la empresa); y auditoría. El JSON lleva `manifest` con recuentos por sección, módulos no disponibles, límite por sección y exclusiones. **No incluye:** hashes de contraseña, tokens de sesión/invitación/verificación/recuperación ni sus hashes, claves de Stripe, secretos de webhook ni credenciales (del 2FA solo si está activado y desde cuándo: ni el secreto TOTP ni los códigos de recuperación ni sus hashes) (además de no leerlos, un saneado elimina claves de secreto/hash y redacta valores con forma de clave secreta en campos libres); hash del correo de la prueba ni eventos antiabuso; el snapshot completo de cada informe generado (derivado regenerable; sí van sus metadatos); la imagen de facturas (no se persiste); la configuración interna `tenants.config`; datos de otras empresas; ni copias de seguridad. Límites honestos: secciones con listado capadas a 100.000 registros; es una descarga inmediata autenticada, sin enlace caducable ni generación asíncrona; [PENDIENTE: plazo de exportación tras cancelación/cierre y validación jurídica del alcance antes de prometerla en términos].
7. **Eliminación y retención legal.** Al suprimir una cuenta/empresa o atender una supresión procedente:
   - Revocar sesiones, tokens e invitaciones; desactivar accesos.
   - Eliminar o anonimizar datos operativos que no deban conservarse, respetando la integridad referencial y la inmutabilidad de auditoría/inventario mientras aplique su plazo.
   - Conservar bloqueados los datos exigidos por obligación legal (facturación y documentación fiscal/contable cuando haya cobros reales; registros necesarios para reclamaciones) solo para ese fin y durante [PENDIENTE: plazos confirmados].
   - Si el usuario pertenece a varias empresas, la supresión de su cuenta no debe borrar datos de empresas de las que no es titular; coordinar con cada responsable.
   - Si queda un único propietario, resolver antes la titularidad o el cierre de la empresa.
8. **Copias de seguridad.** La eliminación en producción se propagará a las copias en su ciclo ordinario de purga con plazo máximo [PENDIENTE: según proveedor]. Hasta entonces, las copias quedan restringidas a restauración ante incidentes; si se restaura una copia anterior a una supresión, debe reaplicarse la supresión antes de volver a operar.
9. **Cierre.** Registrar respuesta, fecha, datos entregados/eliminados, excepciones aplicadas y fundamento. Informar del derecho a reclamar ante la AEPD. Si se deniega total o parcialmente, motivarlo.

## 10. Auditoría de cookies y almacenamiento local

Método: revisión del código y de la documentación de autenticación (S3) y experiencia (S5); debe repetirse con el navegador sobre el dominio real antes de publicar y tras añadir cualquier tercero.

| Nombre | Tipo | Finalidad | Duración | Atributos / notas |
|---|---|---|---|---|
| `brandium_session` | Técnica necesaria, propia | Mantener sesión; token en claro solo en la cookie, hash SHA-256 en BD | Inactividad 12 h, máxima 7 días | `HttpOnly`, `SameSite=Strict`, `Path=/`, `Secure` siempre en producción |
| `brandium_csrf` | Técnica necesaria, propia | CSRF double-submit en mutaciones autenticadas | 12 h, se reemite con la sesión | Legible por JS a propósito; `SameSite=Strict`, `Secure` en producción |
| `sessionStorage` (`brandium:notice` y avisos de sesión) | Almacenamiento técnico, no cookie | Avisos transitorios de interfaz en la pestaña | Hasta cerrar la pestaña | Sin tokens; sin seguimiento |

Resultado: **sin cookies de preferencias, analítica ni publicidad**, sin scripts de terceros en la aplicación y sin necesidad de banner de consentimiento con el diseño actual. Un panel de preferencias, si existe, debe tener lo no esencial rechazado por defecto y no activar nada inexistente. Las páginas externas del proveedor de pagos, cuando se activen cobros reales, quedan bajo sus políticas; comprobar entonces si instalan cookies desde el dominio de Brandium.

## 11. Listas de estado

### A. Implementado y probado (S0-S5 + centro de privacidad S6)

- Multi-tenant con `tenant_id`, RLS+FORCE en PostgreSQL, FK compuestas, rol de aplicación sin `BYPASSRLS` exigido en producción y tests de aislamiento.
- Roles owner/admin/manager/employee validados en servidor; al menos un propietario activo; retirar miembro/cambiar rol cierra sesiones.
- Argon2id, verificación de correo, recuperación con token hasheado de un solo uso, sesiones hasheadas con rotación/revocación y caducidades 12 h/7 días.
- Cookies técnicas de sesión y CSRF con `SameSite=Strict` (`Secure` en producción), CSRF double-submit y comprobación de `Origin`; sin analítica/publicidad/cookies no esenciales; `sessionStorage` solo avisos.
- Rate-limit persistente con claves hasheadas en `auth_events`, sin correo ni IP en claro en esa tabla.
- Planes 49/79/99 € sin IVA, anual mensual × 12, Grupo en lista de espera; Stripe Billing solo test, sin claves reales ni cobros, webhooks firmados e idempotentes.
- Interfaz de correo Resend/Postmark preparada sin envío real; fallo explícito en producción sin proveedor y modo `dev` prohibido en producción.
- Notificaciones internas desde hechos reales, onboarding opcional/saltable, cierre de empresa que suspende sin borrar y sin cancelar Stripe automáticamente.
- Auditoría por empresa, consultas parametrizadas, secretos por entorno y escaneo de secretos propio en CI.
- **Centro de privacidad S6** (`#/settings/privacy`, API `/api/privacy*`): documentos versionados servidos desde código con estado de borrador; aceptación separada por documento (contractual/acuse/consentimiento nunca agrupados) registrada con usuario, empresa, documento, versión, fecha, método y evidencia, idempotente por versión; solicitudes de derechos (acceso, rectificación, supresión, limitación, portabilidad, oposición, retirada de consentimiento) con identificador, estado, responsable, plazo orientativo de un mes, resolución y registro de eventos; preferencias de cookies registradas con lo no esencial rechazado por defecto y sin activar tecnología inexistente; registro interno de incidentes con plazo de 72 h desde la detección y campos de notificación a autoridad/personas; exportación completa de la empresa activa en JSON/ZIP/CSV (solo owner/admin, sin hashes, tokens ni claves; ver §9.6 para módulos, exclusiones y límites); solicitud de eliminación solo owner con nombre exacto + contraseña, suspensión de la empresa y cierre de sesiones, sin borrado automático de lo que debe conservarse legalmente ni promesa de borrado inmediato de copias.
- Persistencia S6: PostgreSQL migración `0006_privacy.sql` con RLS + FORCE en las cinco tablas; SQLite v8; memoria de demo equivalente. Permisos nuevos `privacy:manage` y `privacy:export` (owner/admin), validados en servidor.

### B. Borradores creados en S6 (documentación)

- `docs/legal/POLITICA_PRIVACIDAD.md` — política de privacidad en borrador.
- `docs/legal/TERMINOS_CONDICIONES.md` — términos con suscripción recurrente, renovación, cancelación, planes/precios, exportación, suspensión, terminación y ley española, en borrador.
- `docs/legal/CONTRATO_ENCARGADO_TRATAMIENTO.md` — DPA art. 28 completo con anexos de tratamiento, medidas y subencargados, en borrador.
- `docs/legal/COOKIES.md` — política de cookies técnicas, en borrador.
- `docs/PRIVACY.md` — este inventario, registro, proveedores, riesgos/EIPD/DPO, brechas 72 h, derechos/exportación/eliminación y auditoría de cookies.

### C. Validación jurídica necesaria

- Identidad legal, forma jurídica, NIF/CIF, domicilio, correos legal/privacidad/soporte y URL pública de los textos.
- Bases jurídicas definitivas, información arts. 13/14, plazos de conservación y de purga, y aplicación del registro art. 30.
- Decisión DPO y, si procede, designación y comunicación a la AEPD; confirmación de la valoración EIPD.
- Términos B2B: aceptación/evidencia, renovación automática y avisos, prueba gratuita, cambios de precio, gracia por impago, reembolsos, suspensión/terminación, SLA, garantías y limitación de responsabilidad, jurisdicción.
- DPA: autorización general o específica de subencargados, oposición, auditorías, asistencia y costes, certificación de supresión, responsabilidad.
- Facturación con IVA, facturas, conservación fiscal/contable y tratamiento de clientes fuera de España/UE.
- Transferencias internacionales y DPA de Stripe, correo, hosting y base de datos; papel exacto de Stripe.
- Edad mínima/menores, uso de datos agregados/anonimizados si se contempla, y textos comerciales que prometan prueba o funcionalidades futuras.

### D. Información empresarial y decisiones pendientes

- [PENDIENTE: razón social/nombre, NIF/CIF, domicilio, correo legal, correo de privacidad, correo de soporte, teléfono si se publica]
- [PENDIENTE: hosting y región; PostgreSQL gestionado, copias, retención y restauración probada]
- [PENDIENTE: proveedor de correo elegido, dominio verificado SPF/DKIM/DMARC y DPA]
- [PENDIENTE: cuenta Stripe real, activación de cobros, precios live, portal, facturación legal con IVA]
- [PENDIENTE: duración definitiva de prueba gratuita y si exige tarjeta; días de gracia por impago]
- [PENDIENTE: plazo de exportación tras cancelación/cierre; el alcance técnico integral está implementado en rama apilada sin fusionar, pendiente de validación jurídica antes de prometerlo]
- [PENDIENTE: visibilidad del repositorio GitHub público y escaneo de historial]
- [PENDIENTE: responsable interno de privacidad, canal urgente de incidentes y contactos por proveedor]
- [PENDIENTE: decisión DPO, SLA/soporte, política de reembolsos y jurisdicción]
- [PENDIENTE: dominio/URL pública de la aplicación y de los textos legales]

## 12. Próximos pasos sugeridos (sin ejecutar en esta tarea)

1. Completar identidad legal y decidir DPO/responsable interno de privacidad.
2. Elegir hosting/BD en región adecuada y correo transaccional; firmar DPA y actualizar anexos, registro y políticas con datos reales.
3. Decidir visibilidad del repositorio y escanear historial en busca de secretos o datos personales.
4. Fijar conservación/purgas (auditoría, notificaciones, invitaciones, tokens, cuentas sin verificar, copias) e implementar las que falten.
5. Cerrar prueba gratuita, gracia, reembolsos, exportación integral, SLA y responsabilidad; pasar los cuatro textos legales a revisión jurídica.
6. Solo después: activar Stripe real, publicar textos con versión y fecha, y registrar aceptaciones de empresas y usuarios.
