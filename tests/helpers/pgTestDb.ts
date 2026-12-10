import { randomBytes } from 'node:crypto';
import type { PgPool } from '../../src/data/postgres/types.ts';
import { createPsqlPool } from './psqlPool.ts';

/**
 * Base PostgreSQL real para las pruebas. BRANDIUM_TEST_DATABASE_URL apunta a un servidor con permiso para crear bases.
 * Cada suite crea su propia base (brandium_test_<hex>) y la borra al terminar: nunca toca datos existentes.
 * Transporte: el controlador `pg` si está instalado; si no, el puente `psql` (solo pruebas). Se informa cuál se usó.
 */
export const ADMIN_URL = process.env.BRANDIUM_TEST_DATABASE_URL ?? '';
export const REQUIRE_POSTGRES = process.env.REQUIRE_POSTGRES === '1';
export const POSTGRES_AVAILABLE = ADMIN_URL !== '';

export type Transport = 'pg' | 'psql';
let transport: Transport | null = null;

const withDb = (url: string, db: string): string => url.replace(/\/[^/?]*(\?.*)?$/, (_m, q) => `/${db}${q ?? ''}`);

export async function openPool(url: string, max = 4): Promise<PgPool> {
  if (process.env.BRANDIUM_TEST_TRANSPORT !== 'psql') {
    try {
      const spec = 'pg';
      const mod: any = await import(spec);
      const Pool = mod.Pool ?? mod.default?.Pool;
      transport = 'pg';
      return new Pool({ connectionString: url, max }) as PgPool;
    } catch {
      if (process.env.BRANDIUM_TEST_TRANSPORT === 'pg') throw new Error('BRANDIUM_TEST_TRANSPORT=pg pero `pg` no está instalado');
    }
  }
  transport = 'psql';
  return createPsqlPool(url, max);
}

export const currentTransport = (): Transport | null => transport;

export interface TestDb { url: string; name: string; drop(): Promise<void> }

export async function createTestDatabase(): Promise<TestDb> {
  const name = `brandium_test_${randomBytes(6).toString('hex')}`;
  const admin = await openPool(ADMIN_URL, 1);
  try { await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  return {
    url: withDb(ADMIN_URL, name), name,
    async drop() {
      const a = await openPool(ADMIN_URL, 1);
      try { await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await a.end(); }
    },
  };
}
