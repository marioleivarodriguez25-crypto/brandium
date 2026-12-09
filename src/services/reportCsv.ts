import { Decimal } from '../shared/engine/decimal.ts';
import type { ColumnType, Report, ReportRow } from './reportsService.ts';

/**
 * CSV pensado para Excel en español: separador ";", decimales con coma, BOM UTF-8 y saltos CRLF.
 * Los números salen sin símbolo ni separador de miles para que Excel los trate como números.
 * Los textos que empiezan por = + - @ (o tabulador/retorno) se neutralizan para evitar inyección de fórmulas.
 */

const FORMULA_START = /^[=+\-@\t\r]/;

function cell(value: string | null | undefined, type: ColumnType): string {
  if (value === null || value === undefined || value === '') return '';
  let s: string;
  if (type === 'money' || type === 'pct') s = Decimal.parse(value).toFixed(2).replace('.', ',');
  else if (type === 'qty') s = Decimal.parse(value).round(4).toString().replace('.', ',');
  else if (type === 'int' || type === 'date') s = value;
  else s = FORMULA_START.test(value) ? `'${value}` : value;
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function reportToCsv(report: Report): string {
  const line = (row: ReportRow | null) => report.columns.map((c) => cell(row?.[c.key] ?? null, c.type)).join(';');
  const unit = (t: ColumnType) => (t === 'money' ? ' (€)' : t === 'pct' ? ' (%)' : '');
  const head = report.columns.map((c) => cell(c.label + unit(c.type), 'text')).join(';');
  const lines = [head, ...report.rows.map(line)];
  if (report.totals) lines.push(line(report.totals));
  return '﻿' + lines.join('\r\n') + '\r\n';
}
