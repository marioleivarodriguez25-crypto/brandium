// Escaneo básico de secretos sobre los archivos versionados (git ls-files).
// Sin dependencias. Uso: node scripts/scan-secrets.mjs   (código de salida 1 si hay hallazgos)
// Las excepciones están en ALLOW, con su justificación. Complementa, no sustituye, a un escáner dedicado.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const RULES = [
  ['Clave privada', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Stripe clave secreta', /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{10,}\b/],
  ['Stripe webhook secret', /\bwhsec_[0-9A-Za-z]{10,}\b/],
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[0-9A-Za-z_]{20,}\b/],
  ['Slack token', /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Cadena de conexión con contraseña', /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:@/]+:[^\s@/]{3,}@/],
  ['Asignación de secreto literal', /\b(?:password|passwd|secret|api[_-]?key|token)\b["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i],
];

// Excepciones justificadas: [ruta (prefijo), motivo]
const ALLOW = [
  ['tests/', 'contraseñas de prueba ficticias'],
  ['demo/', 'contraseña pública de las cuentas de la demo (datos ficticios, sin acceso a nada real)'],
  ['scripts/scan-secrets.mjs', 'contiene los patrones de búsqueda'],
];

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const found = [];
for (const f of files) {
  if (/\.(woff2?|png|jpe?g|gif|ico|svg)$/i.test(f)) continue;
  const allowed = ALLOW.find(([p]) => f === p || f.startsWith(p));
  let text;
  try { text = readFileSync(f, 'utf8'); } catch { continue; }
  text.split('\n').forEach((line, i) => {
    for (const [name, re] of RULES) {
      if (!re.test(line)) continue;
      if (allowed) continue;
      found.push(`${f}:${i + 1}  ${name}`);
    }
  });
}
if (found.length) {
  console.error('Posibles secretos encontrados:\n' + found.join('\n'));
  process.exit(1);
}
console.log(`Escaneo de secretos: ${files.length} archivos revisados, sin hallazgos (excepciones: ${ALLOW.map((a) => a[0]).join(', ')}).`);
