import { SupplierDirectoryAdmin, DirectoryAdminError } from '../supplier-directory/admin.ts';
import type { SupplierDirectoryAdminStore } from '../supplier-directory/store.ts';
import { SqliteRepository } from '../data/sqlite.ts';
import { postgresConfigFromEnv, redactConnection } from '../data/postgres/config.ts';
import { createPgPool } from '../data/postgres/pool.ts';
import { PostgresRepository } from '../data/postgres/repository.ts';

/**
 * Administración interna del directorio de proveedores (Descubrir).
 *
 * Es la ÚNICA vía de escritura global: no hay panel público ni API de
 * administración. En PostgreSQL exige BRANDIUM_DIRECTORY_ADMIN_DATABASE_URL
 * con un login que herede de brandium_directory_admin (creado por la
 * migración 0018); el login de la aplicación (brandium_app) no puede
 * escribir fichas ni ver las no verificadas, y este CLI se niega a usar
 * DATABASE_URL para no confundir credenciales. En SQLite, acceso al
 * fichero (--sqlite ruta.db) es la credencial.
 *
 * Uso:
 *   npm run directory:admin -- list [--status pending|verified|suspended|retired]
 *   npm run directory:admin -- create --name "…" --categories carne,congelados \
 *       --provinces 14,23 [--slug …] [--description …] [--contact-name …]
 *       [--phone …] [--email …] [--website https://…] [--tax-id …]
 *       [--min-order-amount 120] [--min-order-note "sin mínimo"]
 *       [--delivery-days mon,wed,fri] [--delivery-window "06:00–10:00"]
 *   npm run directory:admin -- verify <id> --consent-at 2026-12-22T10:00:00Z \
 *       --consent-note "Confirmó datos y permiso por teléfono" [--verified-by <uuid>]
 *   npm run directory:admin -- feature <id> --from 2027-01-01 --until 2027-01-31
 *   npm run directory:admin -- unfeature|suspend|retire <id>
 *   npm run directory:admin -- suggestions
 *   npm run directory:admin -- suggestion-status <id> pending|reviewing|accepted|rejected
 *   (añade --sqlite ruta.db a cualquier comando para SQLite local)
 *
 * Toda ficha nace pending; verificar exige permiso registrado. Este CLI
 * no contacta con proveedores ni cobra destacados: solo registra lo que
 * una persona ya confirmó fuera. Ver docs/SUPPLIER_DIRECTORY.md.
 */

const args = process.argv.slice(2);
const cmd = args[0];
const rest = args.slice(1);

function opt(name: string): string | undefined {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
}
const positional = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1]?.startsWith('--')));
const list = (v: string | undefined): string[] =>
  (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);

const COMMANDS = ['list', 'create', 'verify', 'feature', 'unfeature', 'suspend', 'retire', 'suggestions', 'suggestion-status'];
if (!cmd || !COMMANDS.includes(cmd)) {
  console.error(`Uso: supplierDirectory.ts <${COMMANDS.join('|')}> [opciones] [--sqlite ruta.db]`);
  console.error('Ver docs/SUPPLIER_DIRECTORY.md para el flujo completo.');
  process.exit(2);
}

async function openStore(): Promise<{ store: SupplierDirectoryAdminStore; close: () => Promise<void>; describe: string }> {
  const sqlitePath = opt('sqlite');
  if (sqlitePath) {
    const repo = new SqliteRepository(sqlitePath);
    return { store: repo, close: async () => repo.close(), describe: `SQLite ${sqlitePath}` };
  }
  const url = process.env.BRANDIUM_DIRECTORY_ADMIN_DATABASE_URL?.trim();
  if (!url) {
    throw new DirectoryAdminError(
      'Falta BRANDIUM_DIRECTORY_ADMIN_DATABASE_URL (login que herede de brandium_directory_admin) '
      + 'o --sqlite ruta.db. No se usa DATABASE_URL: las credenciales de la app no pueden escribir el directorio.');
  }
  const cfg = postgresConfigFromEnv({ ...process.env, DATABASE_URL: url });
  const pool = await createPgPool(cfg);
  const repo = new PostgresRepository(pool);
  return { store: repo, close: () => repo.close(), describe: `PostgreSQL ${redactConnection(cfg)}` };
}

try {
  const { store, close, describe } = await openStore();
  try {
    console.log(`Directorio de proveedores · ${describe}`);
    const admin = new SupplierDirectoryAdmin({ store });
    if (cmd === 'list') {
      const status = opt('status');
      const rows = (await admin.list()).filter((e) => !status || e.status === status);
      if (!rows.length) console.log('Sin fichas.');
      for (const e of rows) {
        console.log(`${e.id}  [${e.status}]  ${e.name}  (${e.slug})  `
          + `categorías=${e.categories.join(',')} provincias=${e.provinces.join(',')}`
          + `${e.featuredFrom ? ` destacado=${e.featuredFrom}..${e.featuredUntil}` : ''}`);
      }
    } else if (cmd === 'create') {
      const entry = await admin.create({
        name: opt('name') ?? '',
        slug: opt('slug'),
        description: opt('description'),
        contactName: opt('contact-name') ?? null,
        phone: opt('phone') ?? null,
        email: opt('email') ?? null,
        website: opt('website') ?? null,
        taxId: opt('tax-id') ?? null,
        minOrderAmount: opt('min-order-amount') ?? null,
        minOrderNote: opt('min-order-note') ?? null,
        deliveryDays: list(opt('delivery-days')) as never,
        deliveryWindow: opt('delivery-window') ?? null,
        categories: list(opt('categories')) as never,
        provinces: list(opt('provinces')) as never,
      });
      console.log(`Ficha creada en pending (no se lista hasta verificarla con permiso): ${entry.id} ${entry.name} (${entry.slug})`);
    } else if (cmd === 'verify') {
      const id = positional[0] ?? '';
      const entry = await admin.verify(id, {
        consentAt: opt('consent-at') ?? '',
        consentNote: opt('consent-note') ?? '',
        verifiedBy: opt('verified-by') ?? null,
      });
      console.log(`Ficha verificada y publicada en Descubrir: ${entry.id} ${entry.name}`);
    } else if (cmd === 'feature') {
      const entry = await admin.feature(positional[0] ?? '', opt('from') ?? '', opt('until') ?? '');
      console.log(`Destacado activado (manual, sin cobro): ${entry.name} ${entry.featuredFrom}..${entry.featuredUntil}`);
    } else if (cmd === 'unfeature' || cmd === 'suspend' || cmd === 'retire') {
      const entry = await admin[cmd](positional[0] ?? '');
      console.log(`Ficha actualizada: ${entry.id} ${entry.name} [${entry.status}]`
        + `${entry.featuredFrom ? ` destacado=${entry.featuredFrom}..${entry.featuredUntil}` : ' sin destacado'}`);
    } else if (cmd === 'suggestions') {
      const rows = await admin.listSuggestions();
      if (!rows.length) console.log('Sin propuestas.');
      for (const r of rows) {
        console.log(`${r.id}  [${r.status}]  ${r.name}  categoría=${r.category} provincia=${r.provinceCode} empresa=${r.tenantId}`
          + `${r.contact ? ` contacto=${r.contact}` : ''}`);
      }
    } else if (cmd === 'suggestion-status') {
      await admin.setSuggestionStatus(positional[0] ?? '', positional[1] ?? '');
      console.log(`Propuesta ${positional[0]} marcada como ${positional[1]}.`);
    }
  } finally {
    await close();
  }
} catch (err) {
  console.error(err instanceof DirectoryAdminError ? err.message : `Error: ${(err as Error).message}`);
  process.exit(1);
}
