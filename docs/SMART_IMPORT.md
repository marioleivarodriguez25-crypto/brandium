# Importación Inteligente

Importación Inteligente pone Brandium en marcha desde los ficheros que ya tiene un
restaurante: Excel o CSV de proveedores, ingredientes, recetas, productos de
carta/TPV, precios de compra, stock inicial y ventas históricas. Cada tipo tiene
plantilla descargable en CSV y XLSX. Nada se inserta sin revisión del usuario.

## Proceso en 5 pasos

1. **Subir archivo** (CSV o XLSX, máximo 2 MB y 5.000 filas).
2. **Analizar contenido**: se lee la primera hoja/tabla con el parser ya usado por
   Brandium Sales (separadores `;`, `,` o tabulador; comillas RFC 4180; BOM;
   XLSX sin dependencias nuevas y con límites anti zip-bomb).
3. **Identificar columnas**: Brandium propone la correspondencia con los campos
   del tipo elegido. El usuario puede cambiarla columna a columna, ignorar
   columnas o dejar campos sin mapear. La correspondencia confirmada se recuerda
   por empresa y tipo para la próxima importación.
4. **Vista previa editable**: cada fila se puede corregir, incluir o excluir y
   revalidar antes de confirmar. En pantalla se editan hasta 200 filas; la
   confirmación incluye todas las filas enviadas.
5. **Validar y confirmar**: el servidor revalida todo. Si hay errores en filas
   incluidas, no se inserta nada. La aplicación es transaccional: si algo falla
   a mitad, se revierte entera y el trabajo queda registrado como fallido.

## Tipos y plantillas

| Tipo | Qué crea/actualiza | Notas |
|---|---|---|
| Proveedores | Proveedores | CIF/NIF, contacto, teléfono, correo, dirección, activo |
| Ingredientes | Ingredientes de Kitchen | Precio sin IVA, cantidad/unidad de compra, unidad de consumo, merma; proveedor por nombre si existe |
| Recetas | Recetas de Kitchen | Una fila por línea de ingrediente, agrupadas por plato; cabecera repetida debe coincidir |
| Productos | Catálogo carta/TPV | Nombre tal como aparece en carta/TPV, precio con IVA, IVA y receta vinculada opcional; al vincular se sincroniza la correspondencia de Brandium Sales |
| Precios de compra | Precio vigente + histórico | Solo ingredientes existentes; fecha efectiva opcional no futura |
| Stock inicial | Movimientos de inventario | Modo fijar (corrección) o sumar (ajuste); mínimo opcional **por local**; columna «local» opcional por fila (vacío = principal; el mismo ingrediente puede venir una vez por local) |
| Ventas históricas | Ventas de Brandium Sales | Reutiliza parser, anti-duplicados, pendientes, mapeos TPV→receta y coste histórico de Sales |

Duplicados: en proveedores, ingredientes, recetas y productos el usuario elige
**omitir** los existentes o **actualizarlos**. Precios, stock y ventas aplican su
propia lógica: un precio ya vigente se marca duplicado, el stock se fija/suma con
movimiento trazable y las ventas usan el anti-duplicados de Sales (id externo y
huella exacta).

## Detección inteligente

La vista previa marca, antes de importar:

- ingredientes/proveedores/productos/recetas repetidos en el fichero o ya existentes;
- unidades incorrectas o incompatibles;
- precios inválidos o negativos y cantidades no positivas;
- recetas incompletas: ingrediente inexistente, repetido, cabecera contradictoria
  entre líneas o más de 80 líneas;
- columnas desconocidas y campos obligatorios sin mapear o vacíos;
- avisos: proveedor no encontrado al importar ingredientes, producto sin receta
  vinculada, venta sin receta (pendiente, sin coste inventado).

El usuario corrige en la propia vista previa o ajusta el mapeo de columnas y
revalida. Las filas excluidas no bloquean la confirmación.

## Unidades

Conversiones solo dentro de la misma dimensión, con decimales exactos:

- masa: kg ↔ g;
- volumen: litros ↔ ml;
- conteo: docenas ↔ unidades.

Nunca se convierte peso a volumen (ni al revés) sin una densidad válida: el
modelo no guarda densidades, así que una fila que lo pida se marca como error
con explicación. Las fórmulas de Kitchen no se tocan.

## Asistente de configuración inicial

La página muestra progreso y pasos pendientes con datos reales de la empresa:
información básica del negocio, proveedores, ingredientes, recetas, productos
(opcional), precios de compra (opcional), stock inicial y ventas históricas
(opcional). El objetivo mostrado es poner Brandium en marcha en unos 20 minutos
si el restaurante dispone de los ficheros preparados. El paso Kitchen del
onboarding enlaza aquí.

## Trazabilidad y reversión

Cada confirmación crea un trabajo de importación (`import_jobs`) con sus
elementos (`import_job_items`): tipo, fichero, hash SHA-256, mapeo usado, modo
de duplicados, contadores, quién y cuándo, y el antes/después de cada cambio.

- Una importación fallida no deja cambios parciales y queda registrada con el motivo.
- Una importación completada se puede **revertir** desde el historial: deshace
  sus elementos en orden inverso (borra lo creado, restaura lo actualizado,
  contramovimiento de stock, soft-delete de ventas, restaura correspondencias).
- Si los datos cambiaron después (precio editado, stock movido, venta modificada,
  dependencias nuevas), la reversión se bloquea con explicación en vez de pisar
  trabajo posterior.

## Facturas por fotografía y OCR

Estado actual, sin maquillar: **OCR no configurado**. No hay ningún proveedor
OCR/IA contratado ni conectado, así que subir una factura no extrae ningún dato
y la interfaz lo dice así. No se simula ninguna extracción.

Lo que sí está preparado:

- subida de factura (JPG/PNG/WebP/PDF, máximo 10 MB) con validación de firma
  real del fichero; el contenido no se persiste, solo metadatos y SHA-256;
- puerto `InvoiceOcrProvider` (`src/imports/ocr.ts`) para conectar un proveedor
  real sin tocar el resto del flujo;
- estructura de extracción: proveedor, CIF/NIF, fecha, número de documento,
  moneda, base, impuestos, total y líneas con producto, cantidad, unidad,
  precio unitario sin IVA, IVA y total de línea;
- relación de productos de la factura con ingredientes existentes por nombre;
- revisión humana obligatoria de lo extraído antes de confirmar;
- los precios **nunca** se actualizan sin confirmación expresa (casilla
  específica) y el proveedor solo se crea si se marca;
- la confirmación de una factura queda trazada como trabajo de importación y
  es reversible.

Para activar OCR real hará falta elegir proveedor, contratarlo, guardar su
credencial por la vía segura (nunca en el repositorio ni por chat), inyectarlo
en `SmartImportService` y probar la extracción con facturas reales antes de
presentarlo como disponible. El entitlement `ocr` sigue `available: false` en
todos los planes.

## Seguridad, permisos y aislamiento

- Todo lleva `tenant_id`: PostgreSQL con RLS + FORCE en `import_jobs`,
  `import_job_items`, `product_catalog`, `import_column_mappings` e
  `invoice_drafts` (migración `0009_smart_import.sql`); SQLite v11 y memoria
  demo filtran por empresa. Ninguna empresa importa ni ve datos de otra.
- Permisos: lectura `business:read` (el empleado consulta progreso, historial
  y plantillas); importar, revertir y facturas exigen `business:write`
  (gestor en adelante). Rutas bajo `/api/import/*` con sesión y CSRF.
- Límites: fichero 2 MB, 5.000 filas, 50 columnas, 2.000 caracteres por celda;
  factura 10 MB y 200 líneas extraídas. Se valida extensión, formato declarado,
  firma ZIP de XLSX, CSV binario/no UTF-8 y firma de imagen/PDF. El parser XLSX
  limita entradas y tamaño descomprimido contra zip-bombs.
- Decimales exactos en precios, cantidades y conversiones; IVA separado donde
  aplica; sin coste inventado para ventas sin receta.

## Limitaciones conocidas

- OCR no conectado (ver arriba): sin proveedor no hay extracción.
- En la demo de navegador, un XLSX comprimido puede fallar por el shim de zlib
  (igual que en Brandium Sales); el servidor real lo lee completo. CSV funciona
  en demo.
- La vista previa edita en pantalla las primeras 200 filas; para corregir filas
  posteriores hay que ajustar el fichero y volver a analizar.
- Las recetas se importan por líneas: un plato con muchas líneas repite su
  cabecera en cada fila de la plantilla.
- Importación Inteligente está incluida en todos los planes
  (`smartImport.available = true`); las ventas históricas siguen ligadas al
  entitlement de Brandium Sales (Profesional/Grupo) como hasta ahora.

## Preparado para futuras versiones

- Proveedor OCR/IA real de facturas sobre el puerto existente.
- Densidades por ingrediente para convertir peso↔volumen con dato válido.
- Importación programada o desde TPV por API (hoy solo ficheros).
- Más hojas por libro XLSX y detección de cabecera que no esté en la primera fila.
