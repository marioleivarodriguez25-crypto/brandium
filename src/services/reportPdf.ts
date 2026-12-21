import { Decimal } from '../shared/engine/decimal.ts';
import type { ColumnType, Report } from './reportsService.ts';

/**
 * PDF real sin dependencias: documento PDF 1.4 con fuente Helvetica estándar,
 * texto seleccionable y paginación. Mismos datos que la vista previa y el CSV
 * (el objeto Report), formateados para lectura humana.
 */

function fmt(value: string | null | undefined, type: ColumnType): string {
  if (value === null || value === undefined || value === '') return '—';
  if (type === 'money') return `${Decimal.parse(value).toFixed(2).replace('.', ',')} €`;
  if (type === 'pct') return `${Decimal.parse(value).toFixed(2).replace('.', ',')} %`;
  if (type === 'qty') return Decimal.parse(value).round(4).toString().replace('.', ',');
  return value;
}

/** WinAnsi: los caracteres fuera de Latin-1 se degradan a '?' en vez de romper el PDF. */
function pdfText(s: string): string {
  return s
    .replace(/[€]/g, 'EUR')
    .replace(/[—–]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?')
    .replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

const wrap = (s: string, max: number): string[] => {
  const out: string[] = [];
  let line = '';
  for (const word of s.split(/\s+/)) {
    if (line && line.length + 1 + word.length > max) { out.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
    while (line.length > max) { out.push(line.slice(0, max)); line = line.slice(max); }
  }
  if (line) out.push(line);
  return out.length ? out : [''];
};

export function reportToPdf(report: Report): Buffer {
  const lines: { text: string; size: number; bold: boolean }[] = [];
  lines.push({ text: 'Brandium', size: 16, bold: true });
  lines.push({ text: report.title, size: 13, bold: true });
  lines.push({ text: report.subtitle, size: 10, bold: false });
  lines.push({ text: `Generado el ${report.generatedAt.slice(0, 10)} ${report.generatedAt.slice(11, 16)} UTC`, size: 9, bold: false });
  lines.push({ text: '', size: 10, bold: false });
  const head = report.columns.map((c) => c.label).join('  |  ');
  for (const l of wrap(head, 118)) lines.push({ text: l, size: 8, bold: true });
  if (report.rows.length === 0) lines.push({ text: 'Sin datos en este periodo.', size: 10, bold: false });
  for (const row of report.rows) {
    const text = report.columns.map((c) => fmt(row[c.key], c.type)).join('  |  ');
    for (const l of wrap(text, 118)) lines.push({ text: l, size: 8, bold: false });
  }
  if (report.totals) {
    const text = report.columns.map((c) => fmt(report.totals?.[c.key], c.type)).join('  |  ');
    for (const l of wrap(`Total: ${text}`, 118)) lines.push({ text: l, size: 8, bold: true });
  }
  lines.push({ text: '', size: 10, bold: false });
  for (const note of report.notes) {
    for (const l of wrap(note, 105)) lines.push({ text: l, size: 8, bold: false });
  }

  // Paginación A4 apaisado para tablas anchas: 842x595 pt, márgenes 36.
  const perPage = 38;
  const pages: string[] = [];
  for (let i = 0; i < lines.length; i += perPage) {
    const chunk = lines.slice(i, i + perPage);
    let y = 555;
    const ops: string[] = [];
    for (const l of chunk) {
      y -= l.size + 5;
      if (l.text) ops.push(`BT /${l.bold ? 'F2' : 'F1'} ${l.size} Tf 36 ${y} Td (${pdfText(l.text)}) Tj ET`);
    }
    pages.push(ops.join('\n'));
  }
  if (pages.length === 0) pages.push('');

  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 5 + i * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  pages.forEach((content, i) => {
    const pageId = pageIds[i] as number;
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] `
      + `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageId + 1} 0 R >>`;
    objects[pageId + 1] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  });

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(pdf, 'latin1');
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) {
    pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
