/** Entornos S7: development | staging | production, separados por configuración. */
export type AppEnv = 'development' | 'staging' | 'production';

export function appEnvFromEnv(env: Record<string, string | undefined>): AppEnv {
  const raw = (env.APP_ENV ?? '').trim().toLowerCase();
  if (raw === 'development' || raw === 'staging' || raw === 'production') return raw;
  if (raw) throw new Error(`APP_ENV="${raw}" no es válido (development|staging|production)`);
  return env.NODE_ENV === 'production' ? 'production' : 'development';
}

/**
 * Guardas de arranque por entorno. En staging/production no se acepta SQLite
 * ni URLs http públicas: los datos reales nunca viven en una configuración de
 * desarrollo, y staging nunca comparte base con producción (cada entorno
 * define su propio DATABASE_URL en su propio gestor de secretos).
 */
export function assertEnvironmentConfig(env: Record<string, string | undefined>): AppEnv {
  const appEnv = appEnvFromEnv(env);
  if (appEnv !== 'development') {
    if ((env.BRANDIUM_DB ?? '').trim().toLowerCase() !== 'postgres') {
      throw new Error(`En ${appEnv} es obligatorio BRANDIUM_DB=postgres con su DATABASE_URL propio del entorno`);
    }
    const base = (env.APP_BASE_URL ?? '').trim();
    if (base && !base.startsWith('https://')) throw new Error(`En ${appEnv}, APP_BASE_URL debe ser https:// (HTTPS obligatorio)`);
    if (appEnv === 'production' && !base) throw new Error('En production es obligatorio APP_BASE_URL=https://…');
  }
  return appEnv;
}
