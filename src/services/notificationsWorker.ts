/**
 * Worker de notificaciones en segundo plano: temporizador dentro del proceso
 * del servidor, como el de informes programados (sin infraestructura
 * externa). Cada pasada sincroniza los hechos reales de cada empresa activa
 * en su contexto RLS (`ExperienceService.syncNotificationsAllTenants`), sin
 * depender de que nadie consulte la pantalla; la consulta sigue
 * sincronizando igual que antes.
 *
 * - Intervalo configurable con `BRANDIUM_NOTIFICATIONS_INTERVAL_MS`
 *   (defecto 5 min; 0 lo apaga; fuera de 10 s–24 h impide arrancar, como
 *   el resto de configuración inválida).
 * - Sin duplicados: la pasada respeta el dedupe existente
 *   (UNIQUE tenant_id+dedupe_key / INSERT OR IGNORE), así que pasadas
 *   repetidas o varias instancias a la vez no crean dos veces el mismo
 *   aviso. Dentro del proceso, además, una pasada nunca se solapa consigo
 *   misma: si la anterior sigue en curso, la siguiente se salta.
 * - No bloquea peticiones: temporizador con `unref()`, trabajo asíncrono
 *   y empresas en serie. Arranque con una primera pasada inmediata y parada
 *   limpia que espera a la pasada en curso antes de cerrar la base de datos.
 * - Observabilidad S7: un log estructurado por pasada (empresas, creadas,
 *   fallidas, duración), sin secretos ni datos de empresa.
 * - En la demo no corre: no hay servidor; las notificaciones nacen al
 *   consultar, como hasta ahora.
 */

export interface NotificationsPassResult {
  tenants: number;
  created: number;
  failed: number;
}

export type NotificationsLog = (
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, unknown>,
) => void;

export const DEFAULT_NOTIFICATIONS_INTERVAL_MS = 300_000; // 5 minutos
const MIN_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Intervalo desde el entorno: 0 = apagado; inválido = error de arranque. */
export function notificationsIntervalFromEnv(
  env: Record<string, string | undefined>,
): number {
  const raw = (env.BRANDIUM_NOTIFICATIONS_INTERVAL_MS ?? '').trim();
  if (!raw) return DEFAULT_NOTIFICATIONS_INTERVAL_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || (value > 0 && value < MIN_INTERVAL_MS) || value > MAX_INTERVAL_MS) {
    throw new Error(
      `BRANDIUM_NOTIFICATIONS_INTERVAL_MS="${raw}" no es válido (0 para apagarlo, o entre ${MIN_INTERVAL_MS} y ${MAX_INTERVAL_MS} ms)`,
    );
  }
  return value;
}

export interface NotificationsWorkerDeps {
  runPass: () => Promise<NotificationsPassResult>;
  intervalMs: number;
  log?: NotificationsLog;
  now?: () => number;
}

const defaultLog: NotificationsLog = (level, event, fields) => {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields });
  if (level === 'error') console.error(line); else console.log(line);
};

export class NotificationsWorker {
  private readonly d: NotificationsWorkerDeps;
  private readonly log: NotificationsLog;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<NotificationsPassResult & { skipped: boolean }> | null = null;

  constructor(deps: NotificationsWorkerDeps) {
    this.d = deps;
    this.log = deps.log ?? defaultLog;
    this.now = deps.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.d.intervalMs > 0;
  }

  /**
   * Una pasada. Si ya hay una en curso en este proceso se salta (devuelve
   * `skipped: true` sin tocar nada); entre instancias manda el dedupe de
   * la base de datos. Nunca lanza: los fallos quedan en el log.
   */
  runOnce(): Promise<NotificationsPassResult & { skipped: boolean }> {
    if (this.inFlight) {
      return Promise.resolve({ tenants: 0, created: 0, failed: 0, skipped: true });
    }
    const started = this.now();
    let pass!: Promise<NotificationsPassResult & { skipped: boolean }>;
    pass = (async () => {
      try {
        const r = await this.d.runPass();
        this.log(r.failed > 0 ? 'warn' : 'info', 'notifications_worker_pass', {
          tenants: r.tenants, created: r.created, failed: r.failed,
          durationMs: Math.max(0, this.now() - started),
        });
        return { ...r, skipped: false };
      } catch (err) {
        this.log('error', 'notifications_worker_error', {
          error: err instanceof Error ? err.message : 'error desconocido',
          durationMs: Math.max(0, this.now() - started),
        });
        return { tenants: 0, created: 0, failed: 1, skipped: false };
      } finally {
        if (this.inFlight === pass) this.inFlight = null;
      }
    })();
    this.inFlight = pass;
    return pass;
  }

  /** Arranca el temporizador y lanza la primera pasada sin bloquear. */
  start(): boolean {
    if (!this.enabled || this.timer) return false;
    void this.runOnce();
    this.timer = setInterval(() => { void this.runOnce(); }, this.d.intervalMs);
    this.timer.unref?.();
    return true;
  }

  /** Parada limpia: deja de programar y espera a la pasada en curso. */
  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) await this.inFlight.catch(() => undefined);
  }
}
