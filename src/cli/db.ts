import { ConfigError, postgresConfigFromEnv, redactConnection } from '../data/postgres/config.ts';
import { createPgPool } from '../data/postgres/pool.ts';
import { migrate, migrationStatus } from '../data/postgres/migrations.ts';
import { importSqliteToPostgres } from '../data/importSqlite.ts';

/** Uso: node src/cli/db.ts migrate | status | import-sqlite <ruta.db>.  Configuración por variables de entorno (ver docs/POSTGRES.md). */
const cmd = process.argv[2];
if (cmd !== 'migrate' && cmd !== 'status' && cmd !== 'import-sqlite') {
  console.error('Uso: db.ts <migrate|status|import-sqlite ruta.db>');
  process.exit(2);
}
if (cmd === 'import-sqlite' && !process.argv[3]) {
  console.error('Falta la ruta de la base SQLite: db.ts import-sqlite <ruta.db>');
  process.exit(2);
}
try {
  const cfg = postgresConfigFromEnv(process.env);
  const pool = await createPgPool(cfg);
  try {
    console.log(`Base de datos: ${redactConnection(cfg)}`);
    if (cmd === 'migrate') {
      const done = await migrate(pool, { log: (m) => console.log(m) });
      console.log(done.length ? `Aplicadas: ${done.join(', ')}` : 'Nada que aplicar.');
    }
    if (cmd === 'import-sqlite') {
      const done = await migrate(pool, { log: (m) => console.log(m) });
      if (done.length) console.log(`Aplicadas antes de importar: ${done.join(', ')}`);
      const report = await importSqliteToPostgres(process.argv[3] as string, pool);
      for (const t of report.tables) console.log(`${t.table}: leídas ${t.read}, insertadas ${t.inserted}, ya existían ${t.skipped}`);
      console.log(`Importación terminada: ${report.totalInserted} filas nuevas, ${report.totalSkipped} ya existían (sin duplicar). Las sesiones no se importan: hay que iniciar sesión de nuevo.`);
    }
    const st = await migrationStatus(pool);
    console.log(`Versión actual ${st.current} de ${st.latest}; pendientes: ${st.pending.map((p) => `${p.version}_${p.name}`).join(', ') || 'ninguna'}`);
  } finally {
    await pool.end();
  }
} catch (err) {
  console.error(err instanceof ConfigError ? `Configuración: ${err.message}` : `Error: ${(err as Error).message}`);
  process.exit(1);
}
