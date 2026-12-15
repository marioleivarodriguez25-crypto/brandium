/**
 * Observabilidad S7: logs estructurados JSON y métricas en memoria del proceso.
 * Sin dependencias nuevas: el proveedor de monitorización (Sentry/Grafana/…)
 * se conecta fuera, recogiendo stdout y /api/metrics. Ver docs/OPERATIONS.md.
 * Los logs NUNCA incluyen contraseñas, tokens, cookies, claves ni cuerpos.
 */
const SECRET_KEY = /(pass|token|secret|cookie|authorization|api[_-]?key|credential)/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[profundidad]';
  if (typeof value === 'string') {
    return value
      .replace(/(postgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s]+@/gi, '$1***@')
      .replace(/\b(sk|rk|whsec)_[A-Za-z0-9_-]+/g, '$1_***')
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***');
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? '***' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export type LogLevel = 'info' | 'warn' | 'error';
export function logEvent(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...(redact(fields) as object) });
  if (level === 'error') console.error(line); else console.log(line);
}

const BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
export class Metrics {
  private requests = new Map<string, number>();
  private durations: number[] = [];
  private startedAt = Date.now();
  record(method: string, status: number, durationMs: number): void {
    const key = `${method} ${status}`;
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
    this.durations.push(durationMs);
    if (this.durations.length > 5000) this.durations.splice(0, this.durations.length - 5000);
  }
  private percentile(p: number): number {
    if (!this.durations.length) return 0;
    const sorted = [...this.durations].sort((a, b) => a - b);
    return Math.round((sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0) * 10) / 10;
  }
  snapshot(): Record<string, unknown> {
    const mem = typeof process !== 'undefined' && process.memoryUsage ? process.memoryUsage() : null;
    return {
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      requests: Object.fromEntries(this.requests),
      httpLatencyMs: { p50: this.percentile(50), p95: this.percentile(95), p99: this.percentile(99), samples: this.durations.length },
      bucketsMs: BUCKETS,
      ...(mem ? { memoryMb: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) } } : {}),
    };
  }
}
export const metrics = new Metrics();
