import { scrypt, timingSafeEqual, type BinaryLike } from 'node:crypto';
import argon2 from 'argon2';

/**
 * Hash de contraseñas con Argon2id (S3), parámetros OWASP razonables para un servidor
 * web: m=64 MiB, t=3, p=4. El formato guardado es el PHC estándar
 * (`$argon2id$v=19$m=65536,t=3,p=4$sal$hash`), con sal aleatoria por contraseña.
 *
 * Compatibilidad: los hashes heredados `scrypt$N$r$p$sal$hash` (fases anteriores)
 * siguen verificándose; tras un login correcto, AuthService re-hashea a Argon2id de
 * forma transparente (ver `needsRehash`).
 */
export const ARGON2_OPTIONS = { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 } as const;

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password.normalize('NFKC'), { ...ARGON2_OPTIONS });
}

/** ¿El hash guardado debería sustituirse por uno Argon2id con los parámetros actuales? */
export function needsRehash(stored: string): boolean {
  const m = /^\$argon2id\$v=\d+\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(stored);
  if (!m) return true; // scrypt heredado u otro formato antiguo
  return Number(m[1]) < ARGON2_OPTIONS.memoryCost
    || Number(m[2]) < ARGON2_OPTIONS.timeCost
    || Number(m[3]) < ARGON2_OPTIONS.parallelism;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const normalized = password.normalize('NFKC');
  if (stored.startsWith('$argon2')) {
    // Un hash manipulado no debe poder pedir memoria/tiempo absurdos (DoS al verificar).
    const m = /^\$argon2(?:id|i|d)\$v=\d+\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(stored);
    if (!m || Number(m[1]) > 262144 || Number(m[2]) > 10 || Number(m[3]) > 8) return false;
    try {
      return await argon2.verify(stored, normalized);
    } catch {
      return false; // hash corrupto: no verifica, sin filtrar el motivo
    }
  }
  return verifyScryptLegacy(normalized, stored);
}

// ───── scrypt heredado (solo verificación; nunca se crean hashes nuevos así) ─────
function derive(password: string, salt: Buffer, n: number, r: number, p: number, len: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password as BinaryLike, salt, len, { N: n, r, p, maxmem: 128 * n * r * 2 }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

async function verifyScryptLegacy(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [n, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  // Parámetros acotados: un hash manipulado no puede convertir el login en un DoS.
  if (n < 1024 || n > 1048576 || (n & (n - 1)) !== 0 || r < 1 || r > 32 || p < 1 || p > 16) return false;
  const salt = Buffer.from(parts[4] as string, 'base64');
  const expected = Buffer.from(parts[5] as string, 'base64');
  if (salt.length === 0 || expected.length === 0 || expected.length > 128) return false;
  const actual = await derive(password, salt, n, r, p, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Hash Argon2id de relleno (constante, generado con los parámetros actuales) para que
 * "usuario inexistente" tarde lo mismo que "contraseña incorrecta". Su resultado se
 * descarta siempre: nunca autentica a nadie.
 */
const DUMMY_HASH = '$argon2id$v=19$m=65536,t=3,p=4$rF0ynVMxpCr9uCFu1Dew5w$EtxOs4yX2xxZWE8EXWOQtHVIGJ2GZ0oEMfwTPczsM5A';
export const dummyHash = (): Promise<string> => Promise.resolve(DUMMY_HASH);
