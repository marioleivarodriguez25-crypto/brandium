import { ConfigError, postgresConfigFromEnv, redactConnection } from '../data/postgres/config.ts';
import { createPgPool } from '../data/postgres/pool.ts';
import { migrate, migrationStatus } from '../data/postgres/migrations.ts';

/** Uso: node src/cli/db.ts migrate | status.  Configuración por variables de entorno (ver docs/POSTGRES.md). */
const cmd = process.argv[2];
if (cmd !== 'migrate' && cmd !== 'status') {
  console.error('Uso: db.ts <migrate|status>');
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
    const st = await migrationStatus(pool);
    console.log(`Versión actual ${st.current} de ${st.latest}; pendientes: ${st.pending.map((p) => `${p.version}_${p.name}`).join(', ') || 'ninguna'}`);
  } finally {
    await pool.end();
  }
} catch (err) {
  console.error(err instanceof ConfigError ? `Configuración: ${err.message}` : `Error: ${(err as Error).message}`);
  process.exit(1);
}
