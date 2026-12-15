// Comprueba que web/shared (JS generado desde src/shared con `npm run build`) está al día.
// Compila a una carpeta temporal y compara con lo versionado ignorando el estilo de comillas
// (distintas versiones de TypeScript emiten comillas simples o dobles; el código es el mismo).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'brandium-gen-'));
const tsc = process.env.TSC ?? 'node_modules/.bin/tsc';
try {
  execFileSync(tsc, ['-p', 'tsconfig.build.json', '--outDir', tmp], { stdio: 'inherit' });
  const walk = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
  const norm = (s) => s.replace(/\r\n/g, '\n').replace(/"/g, "'");
  const bad = [];
  const fresh = walk(tmp).map((f) => relative(tmp, f));
  for (const rel of fresh) {
    let current;
    try { current = readFileSync(join('web/shared', rel), 'utf8'); } catch { bad.push(`${rel}: falta en web/shared`); continue; }
    if (norm(current) !== norm(readFileSync(join(tmp, rel), 'utf8'))) bad.push(`${rel}: desactualizado`);
  }
  const have = walk('web/shared').map((f) => relative('web/shared', f));
  for (const rel of have) if (!fresh.includes(rel)) bad.push(`${rel}: sobra en web/shared`);
  if (bad.length) { console.error('web/shared no coincide con src/shared. Ejecuta `npm run build` y versiona el resultado:\n' + bad.join('\n')); process.exit(1); }
  console.log(`web/shared al día (${fresh.length} archivos).`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
