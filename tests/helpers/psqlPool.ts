import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { PgClient, PgErrorLike, PgPool, PgResult } from '../../src/data/postgres/types.ts';

/**
 * SOLO PARA PRUEBAS. Transporte hacia un PostgreSQL REAL usando `psql` (una sesión persistente por conexión),
 * para poder verificar SQL, esquema, migraciones, restricciones y transacciones cuando la librería `pg` no
 * está instalada. NO sustituye al controlador `pg`: no prueba sus conversiones de tipos ni su pool.
 *
 * Los parámetros se aplican con PREPARE/EXECUTE de PostgreSQL (el servidor infiere sus tipos igual que con `pg`);
 * los valores se escriben como literales escapados, algo que solo se admite aquí porque los datos de prueba son
 * controlados. El código de producción usa SIEMPRE parámetros enlazados reales.
 */
const NULL_TOKEN = '<<NULL>>';

function literal(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? "'true'" : "'false'";
  if (typeof v === 'number' || typeof v === 'bigint') return `'${String(v)}'`;
  if (v instanceof Date) return `'${v.toISOString()}'`;
  return `'${String(v).replace(/'/g, "''")}'`;
}

function parseCsv(text: string): { header: string[]; rows: string[][] } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const header = rows.shift() ?? [];
  return { header, rows };
}

class PsqlSession {
  private readonly proc: ChildProcessWithoutNullStreams;
  private buffer = '';
  private waiter: ((out: string) => void) | null = null;
  private marker = '';
  private chain: Promise<unknown> = Promise.resolve();
  private seq = 0;
  dead = false;

  constructor(url: string) {
    // stderr se fusiona con stdout (2>&1) para conservar el orden entre errores y marcadores.
    this.proc = spawn('sh', ['-c', 'exec psql "$@" 2>&1', 'psql', '-X', '-q', '--csv', '-d', url,
      '-v', 'VERBOSITY=verbose', '-v', 'ON_ERROR_STOP=0', '-P', `null=${NULL_TOKEN}`], { stdio: ['pipe', 'pipe', 'pipe'] });
    const feed = (d: Buffer): void => { this.buffer += d.toString('utf8'); this.flush(); };
    this.proc.stdout.on('data', feed);
    this.proc.stderr.on('data', feed);
    this.proc.on('exit', () => { this.dead = true; if (this.waiter) { const w = this.waiter; this.waiter = null; w(`ERROR:  08006: conexión psql terminada\n`); } });
  }

  private flush(): void {
    if (!this.waiter) return;
    const end = this.buffer.indexOf(`${this.marker}\n`);
    if (end < 0) return;
    const out = this.buffer.slice(0, end);
    this.buffer = this.buffer.slice(end + this.marker.length + 1);
    const w = this.waiter;
    this.waiter = null;
    w(out);
  }

  run(sql: string): Promise<string> {
    const next = this.chain.then(() => new Promise<string>((resolve) => {
      this.marker = `@@END${++this.seq}@@`;
      this.waiter = resolve;
      this.proc.stdin.write(`${sql}\n\\echo ${this.marker}\n`);
      this.flush();
    }));
    this.chain = next.catch(() => undefined);
    return next;
  }

  async query(text: string, params: unknown[] = []): Promise<PgResult> {
    let sql: string;
    if (params.length === 0) sql = text.replace(/\s*;\s*$/, '') + ';';
    else {
      const name = `s${++this.seq}`;
      sql = `PREPARE ${name} AS ${text};\nEXECUTE ${name}(${params.map(literal).join(', ')});\nDEALLOCATE ${name};`;
    }
    const out = await this.run(sql);
    const err = /^(?:psql:[^\n]*?:\d+: )?ERROR:\s+([0-9A-Z]{5}):\s*([^\n]*)/m.exec(out);
    if (err) {
      const e: PgErrorLike = new Error(err[2]);
      e.code = err[1];
      const c = /constraint "([^"]+)"/.exec(out);
      if (c) e.constraint = c[1];
      throw e;
    }
    // La salida de un SELECT es CSV con cabecera; los DEALLOCATE/DDL no imprimen nada con -q.
    const body = out.replace(/^DEALLOCATE\n?/gm, '');
    if (body.trim() === '') return { rows: [], rowCount: 0 };
    const { header, rows } = parseCsv(body);
    const mapped = rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] === NULL_TOKEN ? null : r[i]])));
    return { rows: mapped, rowCount: mapped.length };
  }

  close(): void {
    if (!this.dead) { this.proc.stdin.end(); this.proc.kill(); }
  }
}

/** Pool de sesiones psql (máximo `max`). Cumple la interfaz PgPool del repositorio. */
export function createPsqlPool(url: string, max = 4): PgPool {
  const idle: PsqlSession[] = [];
  const all = new Set<PsqlSession>();
  const waiting: Array<(s: PsqlSession) => void> = [];
  let ended = false;

  const acquire = (): Promise<PsqlSession> => {
    if (ended) return Promise.reject(new Error('El pool está cerrado'));
    while (idle.length) { const s = idle.pop()!; if (!s.dead) return Promise.resolve(s); all.delete(s); }
    if (all.size < max) { const s = new PsqlSession(url); all.add(s); return Promise.resolve(s); }
    return new Promise((res) => waiting.push(res));
  };
  const give = (s: PsqlSession, destroy: boolean): void => {
    if (destroy || s.dead || ended) { s.close(); all.delete(s); if (!ended && waiting.length) { const w = waiting.shift()!; const n = new PsqlSession(url); all.add(n); w(n); } return; }
    const w = waiting.shift();
    if (w) w(s); else idle.push(s);
  };

  const wrapClient = (s: PsqlSession): PgClient => {
    let released = false;
    return {
      query: (t, p) => s.query(t, p),
      release: (d) => { if (released) throw new Error('Release called on client which has already been released to the pool.'); released = true; give(s, Boolean(d)); },
    };
  };

  return {
    async query(text, params) {
      const s = await acquire();
      try { return await s.query(text, params); } finally { give(s, false); }
    },
    async connect() { return wrapClient(await acquire()); },
    async end() { ended = true; for (const s of all) s.close(); all.clear(); idle.length = 0; },
  };
}
