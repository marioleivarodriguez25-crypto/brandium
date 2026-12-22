import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PgPool } from './postgres/types.ts';
import { SqliteRepository } from './sqlite.ts';

/**
 * Importación SQLite → PostgreSQL (S2).
 *
 * - La base origen no se toca: se copia a un temporal y la copia se migra al esquema actual
 *   (así los datos históricos quedan asignados a la empresa histórica si venían de antes de S2).
 * - Todo ocurre en UNA transacción de PostgreSQL con pg_advisory_xact_lock: dos importaciones
 *   a la vez no se pisan, y si algo falla no queda nada a medias.
 * - Idempotente: cada fila se inserta con ON CONFLICT DO NOTHING conservando su id, así que
 *   repetir la importación no duplica datos. Las relaciones se conservan porque los ids no cambian.
 * - Las sesiones NO se importan: tras migrar, todo el mundo inicia sesión de nuevo.
 * - El 2FA SÍ se importa (secreto cifrado y códigos de recuperación hasheados):
 *   migrar no debe bajar la seguridad. Para que los códigos TOTP verifiquen en
 *   destino hace falta la MISMA BRANDIUM_2FA_ENCRYPTION_KEY en su entorno; sin
 *   ella, la entrada sigue siendo posible con un código de recuperación.
 * - Debe ejecutarse con un usuario de PostgreSQL con permisos de escritura sobre todas las
 *   empresas (el de migraciones), no con el usuario de aplicación restringido por RLS.
 */

const TABLES = [
  'tenants', 'users', 'user_two_factor', 'user_recovery_codes', 'memberships', 'invitations',
  'locations',
  // Directorio global antes que suppliers (directory_entry_id lo referencia)
  // y propuestas tras las empresas; escribir fichas exige heredar de
  // brandium_directory_admin (ver SET LOCAL ROLE más abajo).
  'supplier_directory_entries', 'supplier_directory_categories',
  'supplier_directory_provinces', 'supplier_directory_suggestions',
  'suppliers', 'ingredients', 'ingredient_location_stock', 'recipes', 'recipe_lines',
  'purchases', 'purchase_lines', 'ingredient_price_history',
  'inventory_movements', 'finance_entries', 'deposits', 'settings', 'audit_log',
  'sales_records', 'sales_product_mappings', 'sales_history',
] as const;

export interface ImportTableReport { table: string; read: number; inserted: number; skipped: number }
export interface ImportReport { tables: ImportTableReport[]; totalInserted: number; totalSkipped: number }

const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`;

export async function importSqliteToPostgres(sqlitePath: string, pool: PgPool): Promise<ImportReport> {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-import-'));
  const copy = join(dir, 'origen.db');
  try {
    copyFileSync(sqlitePath, copy);
    // Migra la copia al esquema actual (crea empresa histórica y tenant_id si faltaban).
    const repo = new SqliteRepository(copy);
    repo.close();

    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Solo la importación se serializa así; la operación normal no usa candados globales.
        await client.query('SELECT pg_advisory_xact_lock($1::int)', [727_002]);

        // Columnas reales de destino (sin columnas identity: seq se regenera en orden de lectura).
        const colsRes = await client.query(
          `SELECT table_name, column_name, data_type, is_identity
             FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = ANY($1::text[])
            ORDER BY ordinal_position`,
          [[...TABLES]],
        );
        const destCols = new Map<string, Array<{ name: string; type: string }>>();
        for (const r of colsRes.rows as Array<Record<string, unknown>>) {
          if (r.is_identity === 'YES') continue;
          const list = destCols.get(String(r.table_name)) ?? [];
          list.push({ name: String(r.column_name), type: String(r.data_type) });
          destCols.set(String(r.table_name), list);
        }

        const report: ImportTableReport[] = [];
        // Local principal origen → destino: si la empresa ya tiene principal
        // en PostgreSQL (p. ej. el de la migración 0012) con otro id, las
        // filas que apuntaban al principal de SQLite se remapean a ese.
        const locationRemap = new Map<string, string>();
        for (const table of TABLES) {
          const srcCols = (db.prepare(`PRAGMA table_info(${ident(table)})`).all() as Array<{ name: string }>).map((c) => c.name);
          if (srcCols.length === 0) { report.push({ table, read: 0, inserted: 0, skipped: 0 }); continue; }
          const cols = (destCols.get(table) ?? []).filter((c) => srcCols.includes(c.name));
          if (cols.length === 0) throw new Error(`La tabla ${table} no tiene columnas compatibles entre SQLite y PostgreSQL`);
          const order = srcCols.includes('seq') ? ' ORDER BY seq' : srcCols.includes('id') ? ' ORDER BY id' : '';
          const rows = db.prepare(`SELECT * FROM ${ident(table)}${order}`).all() as Array<Record<string, unknown>>;
          const isDirectoryGlobal = table.startsWith('supplier_directory_')
            && table !== 'supplier_directory_suggestions';
          if (isDirectoryGlobal && rows.length > 0) {
            // La RLS del directorio solo deja escribir al rol admin: el
            // usuario de importación debe heredar de él para esta tabla.
            await client.query('SET LOCAL ROLE brandium_directory_admin');
          }

          let inserted = 0;
          let currentTenant: string | null = null;
          for (const row of rows) {
            // Contexto RLS por empresa de la fila (por si el usuario no es privilegiado).
            const tenantId = typeof row.tenant_id === 'string' ? row.tenant_id : table === 'tenants' && typeof row.id === 'string' ? row.id : null;
            if (tenantId && tenantId !== currentTenant) {
              await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
              currentTenant = tenantId;
            }
            if (table === 'locations' && (row.is_primary === 1 || row.is_primary === true)
              && typeof row.id === 'string' && tenantId) {
              const existing = await client.query(
                'SELECT id::text AS id FROM locations WHERE tenant_id = $1::uuid AND is_primary LIMIT 1',
                [tenantId],
              );
              const destId = existing.rows[0]?.id;
              if (typeof destId === 'string' && destId !== row.id) {
                locationRemap.set(row.id, destId);
                continue; // el principal de destino manda; no se duplica
              }
            }
            const values = cols.map((c) => {
              let v = row[c.name];
              if (c.name === 'location_id' && typeof v === 'string' && locationRemap.has(v)) {
                v = locationRemap.get(v);
              }
              if (v === undefined) return null;
              if (c.type === 'boolean') return v === 1 || v === true || v === '1' || v === 'true';
              if (c.type === 'jsonb' && typeof v === 'string') {
                try { return JSON.stringify(JSON.parse(v)); } catch { return '{}'; }
              }
              return v;
            });
            // audit_log no tiene clave natural en destino (id identity): se deduplica por contenido
            // para que repetir la importación no duplique el historial.
            if (table === 'ingredient_price_history') {
              // Al migrar la copia, SQLite puede generar la entrada inicial del histórico con un id
              // nuevo en cada importación: se deduplica por contenido.
              const dup = await client.query(
                `SELECT 1 AS x FROM ingredient_price_history
                  WHERE tenant_id = $1::uuid AND ingredient_id = $2::uuid AND recorded_at = $3::timestamptz
                    AND purchase_price = $4::numeric AND purchase_quantity = $5::numeric
                    AND purchase_unit = $6 AND waste_pct = $7::numeric AND consumption_unit = $8
                  LIMIT 1`,
                [row.tenant_id, row.ingredient_id, row.recorded_at, row.purchase_price, row.purchase_quantity,
                 row.purchase_unit, row.waste_pct, row.consumption_unit],
              );
              if (dup.rows.length > 0) continue;
            }
            if (table === 'audit_log') {
              const dup = await client.query(
                `SELECT 1 AS x FROM audit_log
                  WHERE tenant_id = $1::uuid AND at = $2::timestamptz
                    AND user_id IS NOT DISTINCT FROM $3 AND user_name = $4 AND action = $5
                    AND entity IS NOT DISTINCT FROM $6 AND entity_id IS NOT DISTINCT FROM $7 AND detail = $8
                  LIMIT 1`,
                [row.tenant_id, row.at, row.user_id ?? null, row.user_name, row.action, row.entity ?? null, row.entity_id ?? null, row.detail ?? ''],
              );
              if (dup.rows.length > 0) continue;
            }
            const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
            const res = await client.query(
              `INSERT INTO ${ident(table)} (${cols.map((c) => ident(c.name)).join(', ')})
               VALUES (${placeholders}) ON CONFLICT DO NOTHING RETURNING 1 AS x`,
              values,
            );
            if (res.rows.length > 0) inserted += 1;
          }
          if (isDirectoryGlobal && rows.length > 0) {
            await client.query('RESET ROLE');
          }
          report.push({ table, read: rows.length, inserted, skipped: rows.length - inserted });
        }

        await client.query('COMMIT');
        return {
          tables: report,
          totalInserted: report.reduce((n, t) => n + t.inserted, 0),
          totalSkipped: report.reduce((n, t) => n + t.skipped, 0),
        };
      } catch (err) {
        try { await client.query('ROLLBACK'); } catch { /* la conexión se descarta abajo */ }
        throw err;
      } finally {
        client.release();
      }
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
