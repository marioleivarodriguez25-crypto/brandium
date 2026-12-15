/**
 * Sustituto de `argon2` para la demo en el navegador: Argon2id es un módulo nativo y
 * no existe en el navegador. La demo inyecta su propio hash/verificación (contraseñas
 * públicas de demostración), así que estas funciones nunca deben llamarse.
 */
const unavailable = (): never => { throw new Error('argon2 no disponible en el navegador (la demo inyecta su hash)'); };
export default {
  argon2d: 0,
  argon2i: 1,
  argon2id: 2,
  hash: unavailable,
  verify: unavailable,
  needsRehash: () => false,
};
