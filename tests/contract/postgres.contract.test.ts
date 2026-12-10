import { PostgresRepository } from '../../src/data/postgres/repository.ts';
import { migrate, migrationStatus } from '../../src/data/postgres/migrations.ts';
import { defineContract, type Harness } from './battery.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, currentTransport, openPool } from '../helpers/pgTestDb.ts';

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');

defineContract('PostgresRepository (PostgreSQL real)', async () => {
  const db = await createTestDatabase();
  const open = async (): Promise<PostgresRepository> => {
    const pool = await openPool(db.url);
    await migrate(pool);
    const repo = new PostgresRepository(pool);
    repo.setSchemaVersion((await migrationStatus(pool)).current);
    return repo;
  };
  const h: Harness = {
    repo: await open(),
    reopen: async () => { await h.repo.close(); return open(); },
    cleanup: async () => { await h.repo.close(); await db.drop(); },
  };
  console.log(`# PostgreSQL de pruebas: transporte=${currentTransport()}`);
  return h;
}, { skip: POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida', caps: { dbChecks: true, durable: true } });
