import { inflateRawSync } from 'node:zlib';
import { Decimal } from '../shared/engine/decimal.ts';

/**
 * Lectura de ficheros de importación de ventas (CSV y XLSX) sin dependencias.
 *
 * CSV: separador `;`, `,` o tabulador (detectado en la cabecera), comillas
 * RFC 4180, BOM UTF-8, decimales con coma o punto y fechas YYYY-MM-DD o
 * DD/MM/YYYY (la conversión de valores vive en el servicio).
 *
 * XLSX: es un ZIP de XML. Se lee el directorio central, se descomprime con
 * zlib de Node (deflate) o se lee tal cual (stored) y se parsea la primera
 * hoja con sharedStrings / inlineStr / celdas numéricas. Las celdas numéricas
 * se conservan como texto exacto del XML: nunca pasan por float. Límites de
 * tamaño contra zip-bombs: entradas, tamaño descomprimido por fichero y total.
 */

export interface ImportRow {
  /** Número de fila en el fichero (la cabecera es la 1). */
  row: number;
  cells: string[];
}

export interface ImportTable {
  headers: string[];
  rows: ImportRow[];
}

export class SalesImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SalesImportError';
  }
}

const MAX_ZIP_ENTRIES = 200;
const MAX_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

// ───── CSV ─────

function detectDelimiter(headerLine: string): string {
  const counts: Record<string, number> = { ';': 0, ',': 0, '\t': 0 };
  let inQuotes = false;
  for (const ch of headerLine) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch in counts) counts[ch] = (counts[ch] ?? 0) + 1;
  }
  // En caso de empate manda ';' (Excel en español).
  if ((counts[';'] ?? 0) >= (counts[','] ?? 0) && (counts[';'] ?? 0) >= (counts['\t'] ?? 0)) return ';';
  return (counts[','] ?? 0) >= (counts['\t'] ?? 0) ? ',' : '\t';
}

export function parseCsvTable(input: string): ImportTable {
  const text = input.replace(/^﻿/, '');
  const firstLine = text.split(/\r\n|\r|\n/).find((l) => l.trim() !== '') ?? '';
  const delimiter = detectDelimiter(firstLine);
  const rawRows: ImportRow[] = [];
  let cells: string[] = [];
  let cell = '';
  let inQuotes = false;
  let line = 1;
  let rowStart = 1;
  let touched = false;
  const endCell = () => { cells.push(cell); cell = ''; };
  const endRow = () => {
    endCell();
    if (cells.some((c) => c.trim() !== '')) rawRows.push({ row: rowStart, cells });
    cells = [];
    touched = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        if (ch === '\n') line++;
        cell += ch;
      }
      touched = true;
      continue;
    }
    if (ch === '"' && cell === '') { inQuotes = true; touched = true; continue; }
    if (ch === delimiter) { endCell(); touched = true; continue; }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRow();
      line++;
      rowStart = line;
      continue;
    }
    cell += ch;
    touched = true;
  }
  if (inQuotes) throw new SalesImportError('El CSV tiene comillas sin cerrar');
  if (touched || cell !== '' || cells.length > 0) endRow();
  const [head, ...rows] = rawRows;
  if (!head) throw new SalesImportError('El fichero está vacío');
  return { headers: head.cells.map((h) => h.trim()), rows };
}

// ───── XLSX (ZIP + XML) ─────

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

function readZipDirectory(bytes: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory: firma 0x06054b50, buscada desde el final.
  let eocd = -1;
  const min = Math.max(0, bytes.length - 22 - 65_536);
  for (let i = bytes.length - 22; i >= min; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new SalesImportError('El fichero no es un XLSX válido (no es un ZIP)');
  const count = view.getUint16(eocd + 10, true);
  if (count > MAX_ZIP_ENTRIES) throw new SalesImportError('El XLSX tiene demasiadas partes internas');
  let offset = view.getUint32(eocd + 16, true);
  const entries = new Map<string, ZipEntry>();
  let total = 0;
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) {
      throw new SalesImportError('El XLSX está dañado (directorio ZIP no válido)');
    }
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    if (uncompressedSize > MAX_ENTRY_BYTES) throw new SalesImportError('Una parte del XLSX es demasiado grande');
    total += uncompressedSize;
    if (total > MAX_TOTAL_BYTES) throw new SalesImportError('El XLSX descomprimido es demasiado grande');
    entries.set(name, { name, method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function extractEntry(bytes: Uint8Array, entry: ZipEntry): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const o = entry.localOffset;
  if (o + 30 > bytes.length || view.getUint32(o, true) !== 0x04034b50) {
    throw new SalesImportError('El XLSX está dañado (entrada ZIP no válida)');
  }
  const nameLen = view.getUint16(o + 26, true);
  const extraLen = view.getUint16(o + 28, true);
  const start = o + 30 + nameLen + extraLen;
  const data = bytes.subarray(start, start + entry.compressedSize);
  if (data.length !== entry.compressedSize) throw new SalesImportError('El XLSX está truncado');
  if (entry.method === 0) return data;
  if (entry.method === 8) {
    try {
      // En la demo del navegador el shim de zlib lanza: solo se pueden leer
      // XLSX sin comprimir; en el servidor manda zlib de Node.
      return inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
    } catch {
      throw new SalesImportError('No se pudo descomprimir el XLSX');
    }
  }
  throw new SalesImportError(`El XLSX usa una compresión no soportada (método ${entry.method})`);
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const xmlAttr = (attrs: string, name: string): string | null => {
  const m = new RegExp(`(?:^|\\s)${name.replace(':', '\\:')}="([^"]*)"`).exec(attrs)
    ?? new RegExp(`(?:^|\\s)${name.replace(':', '\\:')}='([^']*)'`).exec(attrs);
  return m ? decodeXmlEntities(m[1] as string) : null;
};

/** Texto de todos los <t> de un fragmento (cadenas compartidas y rich text). */
function textNodes(fragment: string): string {
  let out = '';
  for (const m of fragment.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) out += decodeXmlEntities(m[1] as string);
  return out;
}

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function parseXlsxTable(bytes: Uint8Array): ImportTable {
  const entries = readZipDirectory(bytes);
  const decoder = new TextDecoder();
  const readText = (name: string): string | null => {
    const entry = entries.get(name);
    return entry ? decoder.decode(extractEntry(bytes, entry)) : null;
  };

  const shared: string[] = [];
  const sharedXml = readText('xl/sharedStrings.xml');
  if (sharedXml) {
    for (const m of sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(textNodes(m[1] as string));
  }

  // Primera hoja según xl/workbook.xml, resuelta por sus relaciones.
  let sheetPath: string | null = null;
  const workbook = readText('xl/workbook.xml');
  if (workbook) {
    const firstSheet = /<sheet\b([^>]*)\/?>/.exec(workbook);
    const relId = firstSheet ? xmlAttr(firstSheet[1] as string, 'r:id') : null;
    const rels = readText('xl/_rels/workbook.xml.rels');
    if (relId && rels) {
      for (const m of rels.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
        if (xmlAttr(m[1] as string, 'Id') === relId) {
          const target = xmlAttr(m[1] as string, 'Target') ?? '';
          sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
          break;
        }
      }
    }
  }
  if (!sheetPath || !entries.has(sheetPath)) {
    sheetPath = entries.has('xl/worksheets/sheet1.xml')
      ? 'xl/worksheets/sheet1.xml'
      : [...entries.keys()].find((n) => /^xl\/worksheets\/[^/]+\.xml$/.test(n)) ?? null;
  }
  const sheetXml = sheetPath ? readText(sheetPath) : null;
  if (!sheetXml) throw new SalesImportError('El XLSX no contiene ninguna hoja legible');

  const rawRows: ImportRow[] = [];
  let fallbackRow = 0;
  for (const rowMatch of sheetXml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    fallbackRow++;
    const rowNumber = Number(xmlAttr(rowMatch[1] as string, 'r') ?? fallbackRow) || fallbackRow;
    const cells: string[] = [];
    const inner = rowMatch[2] ?? '';
    for (const cellMatch of inner.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cellMatch[1] as string;
      const body = cellMatch[2] ?? '';
      const ref = xmlAttr(attrs, 'r');
      const idx = ref ? columnIndex(ref) : cells.length;
      if (idx < 0 || idx > 200) continue;
      const type = xmlAttr(attrs, 't') ?? 'n';
      let value = '';
      if (type === 'inlineStr') value = textNodes(body);
      else {
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1];
        const raw = v === undefined ? '' : decodeXmlEntities(v).trim();
        if (type === 's') value = shared[Number(raw)] ?? '';
        else if (type === 'b') value = raw === '1' ? 'TRUE' : 'FALSE';
        else value = raw; // n, str, e: texto exacto (fórmula = valor cacheado en <v>)
      }
      while (cells.length <= idx) cells.push('');
      cells[idx] = value;
    }
    if (cells.some((c) => c.trim() !== '')) rawRows.push({ row: rowNumber, cells });
  }
  const [head, ...rows] = rawRows;
  if (!head) throw new SalesImportError('La primera hoja del XLSX está vacía');
  return { headers: head.cells.map((h) => h.trim()), rows };
}

// ───── Valores ─────

/**
 * Número de importación a decimal exacto en texto: acepta «12,50», «12.50»,
 * «1.234,56», «1,234.56», símbolo € y % finales. Con ambos separadores manda
 * el último como decimal. Devuelve null si no es un número.
 */
export function parseImportNumber(raw: string): string | null {
  let s = raw.trim().replace(/[€%\s ]/g, '');
  if (s === '') return null;
  const hasDot = s.includes('.');
  const hasComma = s.includes(',');
  if (hasDot && hasComma) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (hasComma) {
    if ((s.match(/,/g) ?? []).length > 1) return null;
    s = s.replace(',', '.');
  }
  const parsed = Decimal.tryParse(s);
  return parsed ? parsed.toString() : null;
}

const isoDate = (y: number, m: number, d: number): string | null => {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};

/**
 * Fecha de importación a YYYY-MM-DD: acepta YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY,
 * YYYYMMDD y serial de Excel (días desde 1899-12-30, celdas fecha de XLSX).
 */
export function parseImportDate(raw: string): string | null {
  const s = raw.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return isoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(s);
  if (m) return isoDate(Number(m[3]), Number(m[2]), Number(m[1]));
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return isoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const serial = Math.floor(Number(s));
    if (serial >= 20_000 && serial <= 80_000) {
      const date = new Date(Date.UTC(1899, 11, 30) + serial * 86_400_000);
      return isoDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
    }
  }
  return null;
}
