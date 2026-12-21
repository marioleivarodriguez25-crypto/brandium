import { randomBytes } from 'node:crypto';

/**
 * 2FA TOTP (RFC 6238 / HOTP RFC 4226) sin dependencias nuevas.
 *
 * Por qué implementación propia en TypeScript puro y no `node:crypto`:
 * la demo ejecuta ESTE mismo código en el navegador, donde el shim de
 * `node:crypto` (demo/shims/crypto.ts) no tiene HMAC ni cifrado. Una sola
 * implementación para servidor y demo evita dos caminos que puedan divergir;
 * los tests la contrastan con los vectores RFC 4226/6238, con vectores
 * NIST de AES-GCM y con `node:crypto` como oráculo (solo en tests).
 *
 *  · TOTP: HMAC-SHA1 (el algoritmo que esperan las apps de autenticación),
 *    6 dígitos, periodo de 30 s, ventana de ±1 paso al verificar.
 *  · Secreto: 20 bytes aleatorios (160 bits), mostrado una sola vez en
 *    base32 / URI otpauth al activarlo. En la base de datos solo vive
 *    cifrado con AES-256-GCM (nonce aleatorio de 12 bytes, AAD = userId,
 *    así un ciphertext copiado a otra fila no descifra). La clave de
 *    cifrado llega por entorno (BRANDIUM_2FA_ENCRYPTION_KEY) y nunca se
 *    guarda en la base: sin ella no se puede activar el 2FA ni verificar
 *    códigos TOTP (los códigos de recuperación, hasheados, sí funcionan).
 *  · Nada de esto registra secretos ni códigos en logs.
 */

export const TOTP_PERIOD_SEC = 30;
export const TOTP_DIGITS = 6;
const SECRET_BYTES = 20;

// ───── SHA-1 (FIPS 180-1), solo para HMAC del TOTP ─────

function sha1(data: Uint8Array): Uint8Array {
  const ml = data.length;
  const padded = new Uint8Array(((ml + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[ml] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 4, ml * 8, false); // longitudes < 2^29 bytes: basta la palabra baja
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  const rol = (x: number, n: number) => ((x << n) | (x >>> (32 - n))) | 0;
  for (let o = 0; o < padded.length; o += 64) {
    const block = new DataView(padded.buffer, o, 64);
    for (let i = 0; i < 16; i++) w[i] = block.getUint32(i * 4, false);
    for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1);
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number, k: number;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const tmp = (rol(a, 5) + f + e + k + w[i]!) | 0;
      e = d; d = c; c = rol(b, 30); b = a; a = tmp;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
  }
  const out = new Uint8Array(20);
  const odv = new DataView(out.buffer);
  [h0, h1, h2, h3, h4].forEach((h, i) => odv.setUint32(i * 4, h >>> 0, false));
  return out;
}

function hmacSha1(key: Uint8Array, message: Uint8Array): Uint8Array {
  const block = new Uint8Array(64);
  block.set(key.length > 64 ? sha1(key) : key);
  const inner = new Uint8Array(64 + message.length);
  const outerPad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    inner[i] = block[i]! ^ 0x36;
    outerPad[i] = block[i]! ^ 0x5c;
  }
  inner.set(message, 64);
  const innerHash = sha1(inner);
  const outer = new Uint8Array(64 + innerHash.length);
  outer.set(outerPad);
  outer.set(innerHash, 64);
  return sha1(outer);
}

// ───── Base32 (RFC 4648, sin relleno: formato de las claves TOTP) ─────

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(data: Uint8Array): string {
  let bits = 0, value = 0, out = '';
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Uint8Array | null {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
      value &= (1 << bits) - 1;
    }
  }
  return new Uint8Array(out);
}

// ───── HOTP / TOTP ─────

/** Código HOTP para un contador dado (RFC 4226, truncamiento dinámico). */
export function hotp(secret: Uint8Array, counter: number, digits = TOTP_DIGITS): string {
  const msg = new Uint8Array(8);
  const dv = new DataView(msg.buffer);
  dv.setUint32(0, Math.floor(counter / 0x1_0000_0000), false);
  dv.setUint32(4, counter >>> 0, false);
  const hash = hmacSha1(secret, msg);
  const offset = hash[hash.length - 1]! & 0x0f;
  const binary = ((hash[offset]! & 0x7f) << 24) | (hash[offset + 1]! << 16)
    | (hash[offset + 2]! << 8) | hash[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export const totpCounter = (atMs: number): number => Math.floor(atMs / 1000 / TOTP_PERIOD_SEC);

export function totpAt(secret: Uint8Array, atMs: number, digits = TOTP_DIGITS): string {
  return hotp(secret, totpCounter(atMs), digits);
}

const constantTimeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

/**
 * Verifica un código de 6 dígitos con ventana de ±1 paso (deriva de reloj).
 * Devuelve el contador que coincidió (para impedir reutilizar el mismo
 * código: anti-replay) o null si ninguno coincide.
 */
export function verifyTotp(secret: Uint8Array, code: string, atMs: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const counter = totpCounter(atMs);
  let matched: number | null = null;
  for (const delta of [-1, 0, 1]) {
    if (constantTimeEqual(hotp(secret, counter + delta), code)) matched = counter + delta;
  }
  return matched;
}

/** Secreto nuevo de 160 bits. Solo se muestra una vez, al activar. */
export const generateTotpSecret = (): Uint8Array => new Uint8Array(randomBytes(SECRET_BYTES));

export function otpauthUri(email: string, secretBase32: string): string {
  // Etiqueta «emisor:cuenta» con el ':' literal, como en el formato Key URI.
  const label = `Brandium:${encodeURIComponent(email)}`;
  return `otpauth://totp/${label}?secret=${secretBase32}&issuer=Brandium`
    + `&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SEC}`;
}

// ───── AES-256-GCM (FIPS 197 / NIST SP 800-38D), solo cifrar bloques ─────

// S-box generada (inverso en GF(2^8) + transformación afín): sin tablas copiadas a mano.
const SBOX = (() => {
  const p = new Uint8Array(256);
  let x = 1, y = 1;
  do {
    x = x ^ ((x << 1) & 0xff) ^ (x & 0x80 ? 0x1b : 0); // multiplicar por 3 en GF(2^8)
    y ^= (y << 1) & 0xff; y ^= (y << 2) & 0xff; y ^= (y << 4) & 0xff; // inverso por potencias
    y &= 0xff;
    if (y & 0x80) y ^= 0x09;
    const s = y ^ ((y << 1) | (y >>> 7)) ^ ((y << 2) | (y >>> 6)) ^ ((y << 3) | (y >>> 5)) ^ ((y << 4) | (y >>> 4));
    p[x] = ((s ^ 0x63) & 0xff);
  } while (x !== 1);
  p[0] = 0x63;
  return p;
})();

const RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40];

function aes256RoundKeys(key: Uint8Array): Uint8Array[] {
  const words: Uint8Array[] = [];
  for (let i = 0; i < 8; i++) words.push(key.slice(i * 4, i * 4 + 4));
  for (let i = 8; i < 60; i++) {
    const prev = words[i - 1]!;
    let t = new Uint8Array(prev);
    if (i % 8 === 0) {
      t = new Uint8Array([SBOX[prev[1]!]! ^ RCON[i / 8 - 1]!, SBOX[prev[2]!]!, SBOX[prev[3]!]!, SBOX[prev[0]!]!]);
    } else if (i % 8 === 4) {
      t = new Uint8Array([SBOX[prev[0]!]!, SBOX[prev[1]!]!, SBOX[prev[2]!]!, SBOX[prev[3]!]!]);
    }
    const base = words[i - 8]!;
    words.push(new Uint8Array([base[0]! ^ t[0]!, base[1]! ^ t[1]!, base[2]! ^ t[2]!, base[3]! ^ t[3]!]));
  }
  const rounds: Uint8Array[] = [];
  for (let r = 0; r <= 14; r++) {
    const rk = new Uint8Array(16);
    for (let c = 0; c < 4; c++) rk.set(words[r * 4 + c]!, c * 4);
    rounds.push(rk);
  }
  return rounds;
}

const xtime = (x: number): number => ((x << 1) ^ (x & 0x80 ? 0x1b : 0)) & 0xff;

function aes256EncryptBlock(roundKeys: Uint8Array[], input: Uint8Array): Uint8Array {
  const s = new Uint8Array(16); // estado por columnas: s[col*4+row]
  for (let i = 0; i < 16; i++) s[i] = input[i]! ^ roundKeys[0]![i]!;
  for (let round = 1; round <= 14; round++) {
    for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]!]!;
    // ShiftRows
    const t = new Uint8Array(s);
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) s[col * 4 + row] = t[((col + row) % 4) * 4 + row]!;
    }
    if (round < 14) {
      // MixColumns
      for (let col = 0; col < 4; col++) {
        const a = s[col * 4]!, b = s[col * 4 + 1]!, c = s[col * 4 + 2]!, d = s[col * 4 + 3]!;
        s[col * 4] = xtime(a) ^ (xtime(b) ^ b) ^ c ^ d;
        s[col * 4 + 1] = a ^ xtime(b) ^ (xtime(c) ^ c) ^ d;
        s[col * 4 + 2] = a ^ b ^ xtime(c) ^ (xtime(d) ^ d);
        s[col * 4 + 3] = (xtime(a) ^ a) ^ b ^ c ^ xtime(d);
      }
    }
    for (let i = 0; i < 16; i++) s[i] = s[i]! ^ roundKeys[round]![i]!;
  }
  return s;
}

/** Multiplicación en GF(2^128) con el polinomio de GCM (algoritmo de SP 800-38D). */
function ghashMultiply(x: Uint8Array, h: Uint8Array): Uint8Array {
  const z = new Uint8Array(16);
  const v = new Uint8Array(h);
  for (let i = 0; i < 16; i++) {
    for (let bit = 7; bit >= 0; bit--) {
      if ((x[i]! >>> bit) & 1) for (let j = 0; j < 16; j++) z[j] = z[j]! ^ v[j]!;
      const lsb = v[15]! & 1;
      for (let j = 15; j > 0; j--) v[j] = ((v[j]! >>> 1) | ((v[j - 1]! & 1) << 7)) & 0xff;
      v[0] = v[0]! >>> 1;
      if (lsb) v[0] = v[0]! ^ 0xe1;
    }
  }
  return z;
}

function ghash(h: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  let y: Uint8Array = new Uint8Array(16);
  const absorb = (data: Uint8Array) => {
    for (let o = 0; o < data.length; o += 16) {
      const block = new Uint8Array(16);
      block.set(data.subarray(o, o + 16));
      for (let i = 0; i < 16; i++) y[i] = y[i]! ^ block[i]!;
      y = ghashMultiply(y, h);
    }
  };
  absorb(aad);
  absorb(ciphertext);
  const lens = new Uint8Array(16);
  const dv = new DataView(lens.buffer);
  dv.setUint32(4, aad.length * 8, false);
  dv.setUint32(12, ciphertext.length * 8, false);
  for (let i = 0; i < 16; i++) y[i] = y[i]! ^ lens[i]!;
  return ghashMultiply(y, h);
}

function gcmCrypt(roundKeys: Uint8Array[], nonce: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  const counter = new Uint8Array(16);
  counter.set(nonce);
  const dv = new DataView(counter.buffer);
  for (let o = 0; o < data.length; o += 16) {
    dv.setUint32(12, (o / 16) + 2, false); // J0 = nonce||1; el primer bloque de datos usa inc32(J0)
    const keystream = aes256EncryptBlock(roundKeys, counter);
    const n = Math.min(16, data.length - o);
    for (let i = 0; i < n; i++) out[o + i] = data[o + i]! ^ keystream[i]!;
  }
  return out;
}

function gcmTag(roundKeys: Uint8Array[], nonce: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const h = aes256EncryptBlock(roundKeys, new Uint8Array(16));
  const s = ghash(h, aad, ciphertext);
  const j0 = new Uint8Array(16);
  j0.set(nonce);
  new DataView(j0.buffer).setUint32(12, 1, false);
  const mask = aes256EncryptBlock(roundKeys, j0);
  return s.map((byte, i) => byte ^ mask[i]!);
}

// ───── Base64url (sin Buffer: también corre en el navegador) ─────

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64UrlEncode(data: Uint8Array): string {
  let out = '';
  for (let i = 0; i < data.length; i += 3) {
    const a = data[i]!, b = data[i + 1] ?? 0, c = data[i + 2] ?? 0;
    out += B64[a >>> 2]! + B64[((a & 3) << 4) | (b >>> 4)]!;
    if (i + 1 < data.length) out += B64[((b & 15) << 2) | (c >>> 6)]!;
    if (i + 2 < data.length) out += B64[c & 63]!;
  }
  return out;
}

function base64UrlDecode(text: string): Uint8Array | null {
  const clean = text.replace(/=+$/, '');
  if (!/^[A-Za-z0-9_-]*$/.test(clean) || clean.length % 4 === 1) return null;
  const out: number[] = [];
  let bits = 0, value = 0;
  for (const ch of clean) {
    value = (value << 6) | B64.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
      value &= (1 << bits) - 1;
    }
  }
  return new Uint8Array(out);
}

// ───── Cifrado del secreto en reposo ─────

const aadFor = (userId: string): Uint8Array => new TextEncoder().encode(`brandium-2fa:${userId}`);

/**
 * Cifra el secreto TOTP para guardarlo: `v1.<base64url(nonce||ciphertext||tag)>`.
 * La clave (32 bytes) vive solo en el entorno del servidor, nunca en la BD.
 */
export function encryptTotpSecret(key: Uint8Array, userId: string, secret: Uint8Array): string {
  if (key.length !== 32) throw new Error('La clave de cifrado 2FA debe tener 32 bytes');
  const roundKeys = aes256RoundKeys(key);
  const nonce = new Uint8Array(randomBytes(12));
  const ciphertext = gcmCrypt(roundKeys, nonce, secret);
  const tag = gcmTag(roundKeys, nonce, aadFor(userId), ciphertext);
  const packed = new Uint8Array(nonce.length + ciphertext.length + tag.length);
  packed.set(nonce);
  packed.set(ciphertext, nonce.length);
  packed.set(tag, nonce.length + ciphertext.length);
  return `v1.${base64UrlEncode(packed)}`;
}

/** Descifra o devuelve null (clave distinta, dato manipulado, formato ajeno). Nunca lanza con el secreto. */
export function decryptTotpSecret(key: Uint8Array, userId: string, stored: string): Uint8Array | null {
  if (key.length !== 32 || !stored.startsWith('v1.')) return null;
  const packed = base64UrlDecode(stored.slice(3));
  if (!packed || packed.length <= 12 + 16) return null;
  const nonce = packed.subarray(0, 12);
  const tag = packed.subarray(packed.length - 16);
  const ciphertext = packed.subarray(12, packed.length - 16);
  const roundKeys = aes256RoundKeys(key);
  const expected = gcmTag(roundKeys, nonce, aadFor(userId), ciphertext);
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= expected[i]! ^ tag[i]!;
  if (diff !== 0) return null;
  return gcmCrypt(roundKeys, nonce, ciphertext);
}

/**
 * Lee la clave de cifrado 2FA del entorno: 32 bytes en base64/base64url o
 * hexadecimal (64 caracteres). Sin variable → null (2FA no activable);
 * variable presente pero inválida → error de arranque, como el correo/Stripe:
 * mejor fallar al desplegar que guardar secretos mal cifrados.
 */
export function twoFactorKeyFromEnv(env: Record<string, string | undefined>): Uint8Array | null {
  const raw = (env.BRANDIUM_2FA_ENCRYPTION_KEY ?? '').trim();
  if (!raw) return null;
  let key: Uint8Array | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    key = new Uint8Array(32);
    for (let i = 0; i < 32; i++) key[i] = parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  } else {
    key = base64UrlDecode(raw.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  if (!key || key.length !== 32) {
    throw new Error('BRANDIUM_2FA_ENCRYPTION_KEY debe ser una clave de 32 bytes en base64 o hexadecimal '
      + '(p. ej. generada con: openssl rand -base64 32)');
  }
  return key;
}

// ───── Códigos de recuperación ─────

/** Alfabeto de 32 símbolos sin ambiguos (sin I, L, O, U): 12 símbolos = 60 bits por código. */
const RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const RECOVERY_CODE_COUNT = 10;

/** Genera códigos de recuperación en claro (se muestran una sola vez; en BD solo su SHA-256). */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes: string[] = [];
  while (codes.length < count) {
    const bytes = randomBytes(12);
    const chars = Array.from(bytes, (b) => RECOVERY_ALPHABET[b & 31]!);
    const code = `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}`;
    if (!codes.includes(code)) codes.push(code);
  }
  return codes;
}

/** Normaliza un código de recuperación escrito por el usuario o null si no tiene esa forma. */
export function normalizeRecoveryCode(input: string): string | null {
  const clean = input.toUpperCase().replace(/[\s-]/g, '');
  if (clean.length !== 12 || ![...clean].every((ch) => RECOVERY_ALPHABET.includes(ch))) return null;
  return clean;
}
