/**
 * Sustituto de node:zlib para la demo en el navegador: no hay inflate síncrono.
 * La importación XLSX comprimida (deflate) solo funciona en el servidor real;
 * un XLSX sin comprimir (stored) sí se puede leer en la demo porque el parser
 * no llama a inflate para esas entradas.
 */
export const inflateRawSync = (): never => {
  throw new Error('zlib no disponible en la demo');
};
