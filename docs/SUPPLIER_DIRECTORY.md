# Directorio de proveedores (Descubrir)

En Proveedores → **Descubrir**, un local busca proveedores por provincia
de reparto y categoría (carne, pescado, fruta/verdura, bebidas,
congelados, limpieza), ve su ficha y lo añade a **Mis proveedores** con un
toque. Incluido y disponible en los tres planes (Esencial 49 €,
Profesional 79 € y Grupo 99 €/mes sin IVA; entitlement
`supplierDirectory`).

**Estado honesto:** el directorio de producción nace **vacío**. No hay
proveedores reales, ni contacto comercial automatizado, ni cobro a
proveedores, ni destacado de pago, ni panel para proveedores. Las únicas
fichas con datos son las ficticias de la demo (marcadas `isExample`, con
contactos `.example`); PostgreSQL y SQLite rechazan `is_example` por
CHECK, así que una ficha de ejemplo no puede colarse en producción. Sin
fichas verificadas, Descubrir muestra el estado vacío y permite proponer
proveedores.

## Modelo

- `supplier_directory_entries` (global, sin `tenant_id`): ficha del
  proveedor — nombre, descripción, persona de contacto, teléfono, correo,
  web, pedido mínimo (decimal exacto), días/ventana de entrega, estado
  (`pending` / `verified` / `suspended` / `retired`), destacado con
  vigencia, y campos internos que **nunca salen por la API**: `tax_id`,
  fecha y nota del permiso (`consent_at`/`consent_note`) y quién verificó.
- `supplier_directory_categories` y `supplier_directory_provinces`:
  categorías y provincias de **reparto** (códigos INE 01–52, listas
  cerradas en `src/shared/supplierDirectory.ts`). Una ficha puede repartir
  en varias provincias y cubrir varias categorías; aparece en cada una.
- `supplier_directory_suggestions` (por empresa, RLS + FORCE): un local
  propone un proveedor que falta. No se publica sola ni se deduplica
  automáticamente; la administración interna cambia su estado
  (`pending` / `reviewing` / `accepted` / `rejected`).
- `suppliers.directory_entry_id`: origen de la copia añadida, con índice
  único parcial `(tenant_id, directory_entry_id)`.
- `locations.province_code`: provincia del local (código INE, nullable,
  validada contra la lista cerrada; no se adivina desde la dirección).

## Reglas

- **Solo se lista `verified` con permiso registrado.** La BD lo impone con
  CHECK (`verified` ⇒ `consent_at` y `consent_note` no nulos) y el
  servicio lo vuelve a exigir. Sin permiso del proveedor no hay ficha
  pública: nada de publicar datos sacados de una web sin su sí.
- La vista pública se construye campo a campo: `tax_id`, consentimiento y
  `verified_by` no salen en lista ni detalle.
- **Destacado**: manual, con fecha de inicio/fin, pensado para un futuro
  acuerdo comercial (hoy sin cobro ni automatización). Ordena primero
  solo dentro de su categoría (con filtro de categoría); sin categoría el
  orden es alfabético y el destacado no se impone a todo el directorio.
  Caducado, no destaca ni se etiqueta.
- **Añadir es idempotente**: crea la copia en Mis proveedores (nombre,
  contacto, teléfono, correo y notas resumen; el NIF interno no se
  copia). El segundo toque devuelve la misma copia. Si ya existe un
  proveedor manual con el mismo nombre, responde 409
  `supplier_name_conflict` y no duplica ni fusiona en silencio: el local
  decide (renombrar o borrar el manual). Borrar la copia permite volver a
  añadir la ficha.
- `alreadyAdded` se calcula por empresa: otra empresa no ve tu copia ni
  sabe que añadiste la ficha.
- **Permisos**: leer Descubrir es `business:read` (employee también);
  añadir y proponer es `business:write` (owner/admin/manager). El
  employee ve el botón deshabilitado con la explicación.
- **Provincia del local**: Descubrir usa la guardada del local
  seleccionado (o principal); buscar en otra provincia no la sobrescribe.
  Guardarla exige `settings:write` (owner/admin) vía la API de locales,
  con botón explícito; manager/employee pueden buscar en cualquier
  provincia y ven por qué no pueden guardarla.
- Sin precios de producto en las fichas: el directorio no promete precios.

## Seguridad en PostgreSQL (migración 0018)

- Tablas globales con RLS + FORCE. El rol de la aplicación
  (`brandium_app`) solo tiene SELECT y la política solo deja ver fichas
  `verified` (categorías/provincias solo si la ficha es verified). Sin
  INSERT/UPDATE/DELETE: la app **no puede** escribir el directorio ni ver
  fichas `pending`/`suspended`/`retired`.
- La única escritura global es el rol `brandium_directory_admin`
  (NOLOGIN, NOBYPASSRLS), pensado para un login de administración
  separado. No hay API pública de administración.
- Las propuestas van por empresa con RLS + FORCE; el rol admin puede
  revisarlas entre empresas.
- SQLite (v19, con copia de seguridad previa patrón existente) y memoria
  de demo aplican los mismos CHECKs; en SQLite la administración es el
  acceso al fichero.

## Administración interna (CLI)

Sin panel público: `npm run directory:admin`. En PostgreSQL exige la
variable `BRANDIUM_DIRECTORY_ADMIN_DATABASE_URL` con un login que herede
de `brandium_directory_admin`; se niega a usar el `DATABASE_URL` de la
app. Crear ese login (una vez, como propietario de la BD):

```sql
CREATE ROLE brandium_directory_operator LOGIN PASSWORD '…' NOBYPASSRLS;
GRANT brandium_directory_admin TO brandium_directory_operator;
```

En SQLite: `--sqlite ruta.db` (o `BRANDIUM_SQLITE_PATH`).

```bash
npm run directory:admin -- list
npm run directory:admin -- create --name "Cárnicas Ejemplo" \
  --categories carne,congelados --provinces 14,23 \
  --description "…" --contact "…" --phone "…" --email "…" \
  --website "…" --min-order 120 --delivery-days mon,wed,fri \
  --delivery-window "06:00–10:00"
npm run directory:admin -- verify <id> \
  --consent-at 2026-12-22T10:00:00Z --consent-note "Confirmó por teléfono"
npm run directory:admin -- feature <id> --from 2027-01-01 --until 2027-01-31
npm run directory:admin -- unfeature <id>
npm run directory:admin -- suspend <id>   # oculta sin borrar
npm run directory:admin -- retire <id>    # baja definitiva de la ficha
npm run directory:admin -- suggestions
npm run directory:admin -- suggestion-status <id> reviewing
```

El alta siempre entra `pending` e invisible; solo `verify` con permiso
registrado la publica. El importador SQLite→PostgreSQL copia el directorio
asumiendo `brandium_directory_admin` (`SET LOCAL ROLE`), así que quien
importe debe heredar también de ese rol.

## Privacidad

La ficha puede contener datos de una persona física (contacto, teléfono,
correo, NIF interno): Brandium es responsable de ese tratamiento y la
base es el permiso registrado del proveedor, revocable retirando la
ficha. Las propuestas de cada empresa sí son datos de la empresa: salen
en su exportación RGPD (`supplierDirectorySuggestions`, CSV
`supplier-directory-suggestions`); el directorio global no, porque no es
dato de la empresa (sí sale el `directoryEntryId` de sus copias). Ver
inventario en `docs/PRIVACY.md` (filas 34–35). Pendiente de revisión
jurídica como el resto de textos.

## Límites y pendiente

- Directorio vacío hasta que haya proveedores reales que den permiso; el
  bloque «¿Eres proveedor?» de la UI no promete clientes ni visitas y no
  enlaza a ningún contacto inventado.
- Sin cobro a proveedores, sin destacado de pago automatizado, sin panel
  de proveedor, sin deduplicación automática de propuestas y sin
  confirmación de enlace cuando el nombre choca con un proveedor manual
  (409 y decide el local).
