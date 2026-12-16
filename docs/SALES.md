# Brandium Sales (Ventas)

Ventas y devoluciones por plato/producto, importación del TPV (CSV/Excel) y
rentabilidad con **coste histórico**. Página **Ventas** en la navegación
principal, junto a Brandium Kitchen, Finanzas e Informes.

La idea central: cada registro vinculado a una receta de Kitchen **congela el
coste por ración vigente** en el momento de registrarlo, importarlo o
vincularlo (snapshot). Si mañana suben los ingredientes o cambia el escandallo,
las ventas pasadas conservan su coste de entonces. El **margen bruto estimado**
es base imponible menos ese coste estimado de materia prima: **nunca es
beneficio neto** (no incluye personal, alquiler ni ningún otro gasto). El IVA
va siempre separado: la facturación bruta lo incluye, la base imponible no, y
la cuota es la diferencia.

## Permisos

- **Empleado** (solo lectura): consulta análisis, registros, historial,
  correspondencias guardadas y descarga plantillas e informes. La interfaz
  oculta las acciones de escritura.
- **Gestor, administrador y propietario**: además registran, editan, eliminan,
  vinculan, importan y gestionan correspondencias.
- La garantía real es el servidor: escritura sin permiso responde `403`.
  Todo está aislado por empresa (tenant): un establecimiento no ve las ventas
  de otro.

## Panel de análisis

Selector de periodo (desde/hasta, con atajos **Mes actual**, **Mes anterior**
y **Últimos 30 días**) que alimenta resumen, rentabilidad, registros e
informes. El periodo no puede superar 5 años.

Indicadores del periodo, cada uno con comparativa frente al **periodo
anterior equivalente** (mismos días, justo antes):

- Facturación bruta (con IVA, tras descuento; las devoluciones restan).
- Base imponible (sin IVA) y cuota de IVA.
- Unidades netas (vendidas menos devueltas) y precio medio bruto
  (bruto ÷ unidades netas).
- Coste estimado de ingredientes y margen bruto estimado en € y %.
  El % se calcula solo sobre la base imponible de los registros **con coste**,
  para no diluirlo con ventas sin vincular.
- Aviso visible si hay registros **sin vincular**: cuentan en facturación
  (se indica su importe bruto) pero no en coste ni margen. Sin ningún
  registro con coste, coste y margen se muestran como «—», nunca como 0.

**Evolución** diaria, semanal (semana desde el lunes) o mensual, con barras
de facturación bruta y tabla de unidades, bruto, base, IVA, coste, margen y
registros sin vincular por tramo.

**Rentabilidad por plato**: unidades netas, ingresos brutos, base, precio
medio, coste estimado, margen estimado (€, %, por unidad) y contribución al
margen total, ordenado por base imponible. Los productos pendientes aparecen
marcados y sin coste/margen.

**Clasificaciones** con reglas fijas (se muestran en pantalla): más vendidos,
más rentables por unidad, mayor contribución, menor rendimiento, muchas
ventas con poco margen (unidades ≥ mediana y margen % < mediana) y poco
volumen (tercil inferior). Sin datos suficientes, la lista queda vacía.

## Registro manual

Botón **Registrar venta** (también para devoluciones). Campos:

- **Fecha**: hoy o pasada, nunca futura.
- **Tipo**: venta o devolución (la devolución resta unidades e importes).
- **Plato de Kitchen** o **producto libre**: con receta se propone su PVP e
  IVA (editables) y se congela su coste por ración; sin receta queda
  **pendiente de vincular**, sin coste ni margen.
- **Producto**: nombre tal como se vendió (obligatorio si no hay receta).
- **Unidades** (> 0, admite decimales), **precio bruto unitario con IVA**,
  **IVA %**, **descuento %**, **id externo** opcional (id del TPV; si se
  repite entre registros activos, se avisa de duplicado) y **notas**.

En **Registros del periodo** puedes buscar por producto, filtrar solo
pendientes, **editar**, **eliminar** (con confirmación; es borrado suave:
deja de contar y queda trazabilidad), **vincular** pendientes a una receta y
ver el **historial** de cada registro (alta, edición con antes/después,
vinculación, importación, borrado, con fecha y hora).

Editar fecha, unidades o precio **conserva el coste histórico** congelado;
solo se recaptura si cambias la receta vinculada. Vincular un pendiente
congela el coste vigente en ese momento y guarda la correspondencia
nombre → receta para futuras importaciones.

## Importación del TPV (CSV / XLSX)

1. Descarga la **plantilla CSV** o **Excel (.xlsx)** desde la propia página.
2. Sube tu fichero (`.csv` o `.xlsx`, máximo **2 MB** y **5.000 filas**).
   Se analiza automáticamente y se muestra la **vista previa**: nada se
   importa todavía.
3. Revisa el resumen (válidas, vinculadas, pendientes, duplicadas, con
   error) y la tabla fila a fila con errores y avisos.
4. Asigna los **productos sin receta** a su plato con los selectores y pulsa
   *Aplicar correspondencias y revisar* para ver la previa actualizada, o
   déjalos pendientes y vincúlalos después.
5. **Confirmar importación**: se importan las filas válidas (incluidas las
   pendientes, sin coste hasta vincularlas); las de error y las duplicadas
   se omiten. Se muestra el resumen final y las correspondencias elegidas
   quedan guardadas.

### Columnas de la plantilla

Cabecera: `fecha, producto, unidades, precio, iva, descuento_pct, tipo,
id_externo, receta`. Obligatorias: **fecha, producto, unidades y precio**.
El resto puede omitirse o dejarse vacío.

| Columna | Significado | Si falta |
|---|---|---|
| `fecha` | `YYYY-MM-DD` o `DD/MM/YYYY`, nunca futura | error en la fila |
| `producto` | Nombre tal como sale del TPV (máx. 160 caracteres) | error |
| `unidades` | Cantidad > 0 (decimales con coma o punto) | error |
| `precio` | Precio bruto unitario **con IVA**, antes de descuento | error |
| `iva` | Tipo de IVA en % (0–100) | IVA de la receta o 10 % |
| `descuento_pct` | Descuento en % (0–100) | 0 |
| `tipo` | `venta` o `devolucion` | venta |
| `id_externo` | Id del TPV/ticket (máx. 120 caracteres) | sin id |
| `receta` | Nombre exacto de la receta de Kitchen | se busca por el producto |

También se aceptan alias habituales de cabecera (p. ej. `cantidad`,
`precio unitario`, `pvp`, `dto`, `referencia`, `plato`), sin importar
mayúsculas ni acentos. En CSV se detecta el separador (`;`, `,` o tabulador),
se admite BOM UTF-8, comillas y decimales con coma o punto. En XLSX se lee la
primera hoja.

### Cómo se asigna la receta

En este orden: correspondencia elegida en la vista previa →
correspondencia guardada de importaciones/vinculaciones anteriores →
nombre exacto en la columna `receta` → nombre exacto del `producto`
(comparación sin mayúsculas ni acentos). Si nada coincide, la fila es válida
pero queda **pendiente**. Si la columna `receta` nombra una receta que no
existe, la fila queda pendiente con aviso.

El coste congelado de una fila importada es el **vigente al importar**,
aunque la venta sea de meses atrás: no existe histórico de coste de receta
para reconstruir el de entonces. Tenlo en cuenta al importar periodos
antiguos tras una subida de ingredientes.

### Duplicados

- Con `id_externo`: duplicada si ese id ya existe en la empresa o se repite
  dentro del fichero.
- Sin id: duplicada si ya existe (o se repite en el fichero) un registro con
  la misma fecha, producto, unidades, precio, tipo y descuento.

Las duplicadas se marcan en la previa y no se importan: reimportar el mismo
fichero no duplica ventas.

### Correspondencias guardadas

La página lista las correspondencias **nombre del TPV → receta** guardadas y
permite eliminarlas (las ventas ya registradas no cambian). Se crean al
vincular un registro pendiente y al confirmar una importación con
correspondencias elegidas.

### Caveat de la demo en navegador

En la demo que corre entera en el navegador no hay descompresión síncrona:
un **XLSX comprimido** (lo habitual al guardar desde Excel) puede fallar al
importar, y verás el error exacto del servidor en pantalla. En el servidor
real se lee sin problema. En la demo, guarda el mismo fichero como CSV e
impórtalo así; la plantilla XLSX descargada sí se puede reimportar porque se
genera sin comprimir.

## Informes descargables (CSV)

Cinco informes del periodo elegido (con la agrupación de evolución
seleccionada), en CSV para Excel en español:

- **Ventas del periodo**: registro a registro con bruto, base, IVA, coste y
  margen estimados, vinculación, origen e id externo, con fila de totales.
- **Rentabilidad por plato**: la tabla de productos con contribución y peso
  en ingresos.
- **Evolución de ingresos**: un tramo por fila (día/semana/mes).
- **Contribución al margen**: productos con coste ordenados por margen.
- **Bajo rendimiento**: unión de menor rendimiento, muchas ventas con poco
  margen y poco volumen, con el motivo de cada uno.

## Definiciones financieras

Por registro, con signo (+ venta, − devolución) y decimales exactos:

- Bruto tras descuento = signo × unidades × precio bruto × (1 − descuento/100).
- Base imponible = bruto ÷ (1 + IVA/100); cuota de IVA = bruto − base.
- Coste estimado = signo × unidades × coste por ración congelado (snapshot).
- Margen bruto estimado = base imponible − coste estimado.
- Margen % = margen ÷ base × 100 (en el periodo, solo sobre la base con coste).

Sin receta vinculada no hay coste ni margen (`null`, jamás 0 inventado). El
margen descuenta solo materia prima estimada: **no es beneficio neto** y no
sustituye al resultado de Finanzas, que sí incluye gastos y la materia prima
de las compras recibidas. Registrar ventas aquí no crea apuntes en Finanzas
ni descuenta inventario.

## API (resumen)

`GET/POST /api/sales`, `GET/PUT/DELETE /api/sales/:id`,
`POST /api/sales/:id/link`, `GET /api/sales/:id/history`,
`GET /api/sales/summary|products?from&to&groupBy=day|week|month`,
`GET /api/sales/template.csv|.xlsx`,
`POST /api/sales/import/preview` y `/api/sales/import` con JSON
`{filename, format?, contentBase64|content, mappings?}`,
`GET /api/sales/report.csv?type=sales|products|evolution|contribution|low-performance`,
`GET/PUT /api/sales/mappings`.
