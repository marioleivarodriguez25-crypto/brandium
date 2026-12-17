// Importación Inteligente: asistente de configuración inicial, importación
// CSV/Excel por tipo en 5 pasos (subir → analizar → identificar columnas →
// vista previa editable → validar y confirmar), historial con reversión y
// facturas por foto. OCR: sin proveedor configurado se dice tal cual y no se
// extrae ni se simula ningún dato; los precios nunca cambian sin confirmar.
import { api } from '../api.js';
import { h, clear, icon, dateTime } from '../dom.js';
import { select, textInput } from '../forms.js';
import { canTenant } from '../session.js';
import { confirmDialog, emptyState, errorState, kpi, loadingState, toast } from '../ui.js';

const STATUS_LABELS = {
  valid: ['Válida', 'good'],
  warning: ['Con avisos', 'warn'],
  duplicate: ['Duplicada', 'warn'],
  error: ['Error', 'bad'],
};
const ACTION_LABELS = {
  create: 'Crear', update: 'Actualizar', apply: 'Aplicar', skip: 'Omitir', error: 'Corregir',
};
const JOB_STATUS = {
  completed: ['Completada', 'good'],
  failed: ['Fallida (revertida)', 'bad'],
  reverted: ['Revertida', 'warn'],
};
const INVOICE_STATUS = {
  ocr_not_configured: ['OCR no configurado', 'warn'],
  extracted: ['Extraída, pendiente de revisión', 'warn'],
  reviewed: ['Revisada, pendiente de confirmar', 'warn'],
  confirmed: ['Confirmada', 'good'],
  failed: ['Lectura fallida', 'bad'],
};
const MAX_RENDER_ROWS = 200;

async function fileToBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function mount(container, initialKind) {
  const writable = canTenant('manager');
  container.append(
    h('div', { class: 'page-head' },
      h('div', null,
        h('div', { class: 'eyebrow' }, 'Importación Inteligente'),
        h('h1', { class: 'page-title' }, 'Pon Brandium en marcha con tus ficheros'),
        h('p', { class: 'page-sub' },
          'Importa proveedores, ingredientes, recetas, productos, precios, stock inicial y ventas históricas desde Excel o CSV. ',
          'Nada se inserta sin tu revisión: primero ves errores, duplicados y avisos, corriges en pantalla y solo entonces confirmas.'))),
  );
  const root = h('div', { class: 'stack' }, loadingState(4));
  container.append(root);

  let overview = null;
  let ingredients = [];
  let kind = initialKind || 'suppliers';
  let duplicateMode = 'skip';
  let filePayload = null; // { filename, format, contentBase64 }
  let preview = null;
  let rows = []; // filas editables con include
  let busy = false;
  let result = null;
  let selectedInvoiceId = null;
  let invoiceDraft = null; // copia editable de la extracción revisada

  const definition = () => overview?.definitions.find((d) => d.kind === kind);
  const kindLabel = (k) => overview?.definitions.find((d) => d.kind === k)?.label ?? k;

  async function load() {
    clear(root).append(loadingState(4));
    try {
      const [ov, ings] = await Promise.all([api.smartImportOverview(), api.ingredients().catch(() => [])]);
      overview = ov;
      ingredients = Array.isArray(ings) ? ings : [];
      if (!overview.definitions.some((d) => d.kind === kind)) kind = 'suppliers';
      draw();
    } catch (e) {
      clear(root).append(errorState(e, load));
    }
  }

  async function refreshOverview() {
    overview = await api.smartImportOverview();
  }

  function draw() {
    clear(root);
    if (!writable) {
      root.append(h('div', { class: 'notice' },
        'Tu rol es de solo lectura: puedes ver el progreso, el historial y descargar plantillas. ',
        'Importar, revertir y subir facturas requiere rol de gestor o superior.'));
    }
    root.append(setupPanel(), importPanel());
    if (preview) root.append(mappingPanel(), previewPanel());
    if (result) root.append(resultPanel());
    root.append(invoicePanel(), historyPanel());
  }

  // ───── Asistente de configuración inicial ─────

  function setupPanel() {
    const setup = overview.setup;
    const bar = h('div', { class: 'progress-fill' });
    bar.style.width = `${setup.progressPct}%`;
    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Asistente de configuración inicial'),
      h('p', { class: 'panel-sub' },
        `Objetivo: dejar el restaurante listo en unos ${setup.targetMinutes} minutos si ya tienes tus ficheros preparados. `,
        setup.pending.length
          ? `Pendiente: ${setup.pending.join(', ')}.`
          : 'Todos los pasos están completados.'),
      h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(setup.progressPct), 'aria-label': `Configuración inicial al ${setup.progressPct} %` }, bar),
      h('p', { class: 'muted small' }, `${setup.completed} de ${setup.total} pasos esenciales · ${setup.progressPct} %`),
      h('div', { class: 'import-steps' }, setup.steps.map((step) => {
        const content = [
          h('span', { class: `step-dot${step.done ? ' done' : ''}`, 'aria-hidden': 'true' },
            step.done ? icon('check', { size: 14, cls: '' }) : '·'),
          h('span', { class: 'import-step-text' },
            h('strong', null, step.label, step.required ? '' : ' (opcional)'),
            h('small', null, `${step.detail} — ${step.description}`)),
        ];
        if (step.kind) {
          return h('button', {
            class: `import-step${kind === step.kind ? ' current' : ''}`, type: 'button',
            onClick: () => { kind = step.kind; preview = null; rows = []; result = null; draw(); },
          }, content);
        }
        return h('a', { class: 'import-step', href: step.href }, content);
      })));
  }

  // ───── Paso 1-2: elegir tipo y subir fichero ─────

  function stepIndicator() {
    const current = result ? 5 : preview ? 4 : filePayload ? 2 : 1;
    const labels = ['Subir archivo', 'Analizar contenido', 'Identificar columnas', 'Vista previa editable', 'Validar y confirmar'];
    return h('ol', { class: 'stepper import-stepper', 'aria-label': 'Pasos de la importación' },
      labels.map((label, i) => {
        const n = i + 1;
        const done = n < current || (preview && n <= 3);
        return h('li', { class: `step${n === current ? ' current' : ''}${done ? ' done' : ''}`, 'aria-current': n === current ? 'step' : null },
          h('span', { class: 'step-btn step-static' },
            h('span', { class: 'step-dot', 'aria-hidden': 'true' }, done && n !== current ? icon('check', { size: 14, cls: '' }) : String(n)),
            h('span', { class: 'step-label' }, label)));
      }));
  }

  function importPanel() {
    const def = definition();
    const kindSelect = select(
      overview.definitions.map((d) => ({ value: d.kind, label: d.label })), kind);
    kindSelect.setAttribute('aria-label', 'Tipo de importación');
    kindSelect.addEventListener('change', () => {
      kind = kindSelect.value;
      preview = null; rows = []; result = null;
      draw();
    });
    const duplicateSelect = select([
      { value: 'skip', label: 'Duplicados: omitir' },
      { value: 'update', label: 'Duplicados: actualizar existentes' },
    ], duplicateMode);
    duplicateSelect.setAttribute('aria-label', 'Qué hacer con duplicados');
    duplicateSelect.addEventListener('change', () => { duplicateMode = duplicateSelect.value; });

    const fileInput = h('input', {
      class: 'input', type: 'file', accept: '.csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'aria-label': 'Fichero CSV o Excel', disabled: !writable || busy,
    });
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      if (file.size > overview.limits.maxFileBytes) {
        toast(`El fichero supera el límite de ${overview.limits.maxFileBytes / (1024 * 1024)} MB`, 'error');
        return;
      }
      busy = true; draw();
      try {
        filePayload = {
          filename: file.name,
          format: file.name.toLowerCase().endsWith('.xlsx') ? 'xlsx' : 'csv',
          contentBase64: await fileToBase64(file),
        };
        preview = null; rows = []; result = null;
        await analyze();
      } catch (e) {
        toast(e.message ?? 'No se pudo leer el fichero', 'error');
      } finally {
        busy = false; draw();
      }
    });

    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Importar desde Excel o CSV'),
      h('p', { class: 'panel-sub' }, def?.description ?? ''),
      stepIndicator(),
      h('div', { class: 'toolbar import-toolbar' },
        h('div', { class: 'toolbar-filters' },
          kindSelect,
          duplicateSelect,
          fileInput),
        h('div', { class: 'import-actions' },
          h('a', { class: 'btn btn-sm', href: api.smartImportTemplateUrl(kind, 'csv'), download: '' }, 'Plantilla CSV'),
          h('a', { class: 'btn btn-sm', href: api.smartImportTemplateUrl(kind, 'xlsx'), download: '' }, 'Plantilla Excel'),
          filePayload && writable
            ? h('button', { class: 'btn btn-sm', type: 'button', disabled: busy, onClick: () => analyze() },
              busy ? 'Analizando…' : `Reanalizar ${filePayload.filename}`)
            : null)),
      def?.notes?.length
        ? h('ul', { class: 'report-notes' }, def.notes.map((n) => h('li', null, n)))
        : null,
      h('p', { class: 'muted small' },
        `Límites: ${overview.limits.maxFileBytes / (1024 * 1024)} MB y ${overview.limits.maxRows} filas por fichero. `,
        'Conversiones solo dentro del mismo tipo (kg↔g, litros↔ml, docenas↔unidades); nunca peso↔volumen sin densidad.'));
  }

  async function analyze(columnMapping) {
    if (!filePayload) return;
    busy = true;
    try {
      preview = await api.smartImportPreview({
        kind, duplicateMode, ...filePayload,
        ...(columnMapping ? { columnMapping } : {}),
      });
      rows = preview.rows.map((r) => ({ ...r, include: r.action !== 'skip' }));
      result = null;
      toast(`Análisis listo: ${preview.valid} válidas, ${preview.duplicates} duplicadas, ${preview.errors} con error`);
    } catch (e) {
      preview = null; rows = [];
      toast(e.message ?? 'No se pudo analizar el fichero', 'error');
    } finally {
      busy = false;
      draw();
    }
  }

  // ───── Paso 3: identificar columnas ─────

  function mappingPanel() {
    const def = definition();
    const selects = new Map();
    const body = preview.headers.map((header) => {
      const options = [
        { value: '', label: '— Ignorar columna —' },
        ...def.fields.map((f) => ({ value: f.key, label: `${f.label}${f.required ? ' *' : ''}` })),
      ];
      const control = select(options, preview.columnMapping[header] ?? '');
      control.setAttribute('aria-label', `Campo Brandium para la columna ${header}`);
      selects.set(header, control);
      const unknown = preview.columnMapping[header] === null;
      return h('tr', null,
        h('td', null, header, unknown ? h('span', { class: 'badge warn' }, 'desconocida') : null),
        h('td', null, control));
    });
    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Columnas detectadas'),
      h('p', { class: 'panel-sub' },
        'Relaciona cada columna de tu fichero con un campo de Brandium. ',
        'La correspondencia se recuerda para la próxima importación de este tipo.'),
      preview.unmappedRequiredFields.length
        ? h('div', { class: 'notice warn', role: 'alert' },
          `Faltan campos obligatorios sin columna: ${preview.unmappedRequiredFields.join(', ')}. Asígnalos o corrige las filas a mano.`)
        : null,
      preview.mappingIssues.map((issue) => h('div', { class: 'notice warn', role: 'alert' }, issue)),
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, h('th', null, 'Columna de tu fichero'), h('th', null, 'Campo Brandium'))),
        h('tbody', null, body))),
      writable
        ? h('div', { class: 'import-actions' },
          h('button', {
            class: 'btn', type: 'button', disabled: busy,
            onClick: () => {
              const mapping = {};
              for (const [header, control] of selects) mapping[header] = control.value || null;
              analyze(mapping);
            },
          }, 'Aplicar correspondencias y reanalizar'))
        : null);
  }

  // ───── Paso 4-5: vista previa editable y confirmación ─────

  function fieldControl(field, row) {
    const value = row.values[field.key] ?? '';
    let control;
    if (field.options?.length) {
      control = select([{ value: '', label: '—' }, ...field.options], value);
    } else if (field.type === 'boolean') {
      control = select([
        { value: '', label: '—' }, { value: 'sí', label: 'Sí' }, { value: 'no', label: 'No' },
      ], value);
    } else {
      control = textInput(value, {
        inputmode: field.type === 'decimal' || field.type === 'integer' ? 'decimal' : undefined,
        placeholder: field.required ? 'obligatorio' : '',
      });
    }
    control.classList.add('input-sm');
    control.setAttribute('aria-label', `${field.label}, fila ${row.row}`);
    control.disabled = !writable;
    control.addEventListener('input', () => { row.values[field.key] = control.value; });
    control.addEventListener('change', () => { row.values[field.key] = control.value; });
    return control;
  }

  function previewPanel() {
    const def = definition();
    const included = rows.filter((r) => r.include);
    const blocking = included.filter((r) => r.status === 'error');
    const applicable = included.filter((r) => r.action !== 'skip' && r.status !== 'error');
    const visible = rows.slice(0, MAX_RENDER_ROWS);
    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, `Vista previa editable — ${def.label}`),
      h('p', { class: 'panel-sub' },
        `${preview.filename} · ${preview.total} filas. Corrige los valores, desmarca lo que no quieras importar y revalida antes de confirmar. `,
        'Nada se ha insertado todavía.'),
      h('div', { class: 'grid grid-kpi grid-kpi-5' },
        kpi({ label: 'Filas', value: String(preview.total) }),
        kpi({ label: 'Válidas', value: String(preview.valid), tone: 'good' }),
        kpi({ label: 'Duplicadas', value: String(preview.duplicates), tone: preview.duplicates ? 'warn' : undefined }),
        kpi({ label: 'Con error', value: String(preview.errors), tone: preview.errors ? 'bad' : undefined }),
        kpi({ label: 'Avisos', value: String(preview.warnings), tone: preview.warnings ? 'warn' : undefined })),
      rows.length > MAX_RENDER_ROWS
        ? h('div', { class: 'notice' }, `Se muestran las primeras ${MAX_RENDER_ROWS} filas para editar; al confirmar se procesan las ${rows.length}.`)
        : null,
      h('div', { class: 'table-wrap import-table-wrap' }, h('table', { class: 'import-table' },
        h('thead', null, h('tr', null,
          h('th', null, 'Incluir'),
          h('th', null, 'Fila'),
          h('th', null, 'Estado'),
          def.fields.map((f) => h('th', null, f.label, f.required ? ' *' : '')),
          h('th', null, 'Detección'))),
        h('tbody', null, visible.map((row) => {
          const [label, tone] = STATUS_LABELS[row.status] ?? [row.status, ''];
          const include = h('input', {
            type: 'checkbox', checked: row.include, disabled: !writable,
            'aria-label': `Incluir fila ${row.row}`,
          });
          include.addEventListener('change', () => { row.include = include.checked; draw(); });
          return h('tr', { class: row.status === 'error' ? 'import-row-error' : '' },
            h('td', null, include),
            h('td', { class: 'num' }, String(row.row)),
            h('td', null,
              h('span', { class: `badge ${tone}` }, label),
              h('div', { class: 'muted small' }, ACTION_LABELS[row.action] ?? row.action)),
            def.fields.map((f) => h('td', null, fieldControl(f, row))),
            h('td', { class: 'import-messages' },
              row.errors.map((e) => h('div', { class: 'import-error-text' }, e)),
              row.warnings.map((w) => h('div', { class: 'import-warning-text' }, w)),
              !row.errors.length && !row.warnings.length ? h('span', { class: 'muted' }, '—') : null));
        })))),
      writable
        ? h('div', { class: 'import-actions' },
          h('button', { class: 'btn', type: 'button', disabled: busy, onClick: revalidate },
            busy ? 'Validando…' : 'Revalidar correcciones'),
          h('button', {
            class: 'btn btn-primary', type: 'button',
            disabled: busy || blocking.length > 0 || applicable.length === 0,
            onClick: confirmImport,
          }, `Confirmar importación (${applicable.length} filas)`),
          blocking.length
            ? h('span', { class: 'muted small' }, `Corrige o desmarca ${blocking.length} fila(s) con error para poder confirmar.`)
            : null)
        : null);
  }

  async function revalidate() {
    busy = true; draw();
    try {
      const res = await api.smartImportValidate({
        kind, duplicateMode,
        rows: rows.map((r) => ({ row: r.row, include: r.include, values: r.values })),
      });
      const includes = new Map(rows.map((r) => [r.row, r.include]));
      rows = res.rows.map((r) => ({ ...r, include: includes.get(r.row) ?? r.action !== 'skip' }));
      preview = {
        ...preview,
        total: rows.length,
        valid: rows.filter((r) => r.status === 'valid' || r.status === 'warning').length,
        duplicates: rows.filter((r) => r.status === 'duplicate').length,
        errors: rows.filter((r) => r.status === 'error').length,
        warnings: rows.reduce((n, r) => n + r.warnings.length, 0),
        rows,
      };
      toast('Correcciones revalidadas');
    } catch (e) {
      toast(e.message ?? 'No se pudo revalidar', 'error');
    } finally {
      busy = false; draw();
    }
  }

  async function confirmImport() {
    const applicable = rows.filter((r) => r.include && r.action !== 'skip' && r.status !== 'error');
    const okConfirm = await confirmDialog({
      title: 'Confirmar importación',
      message: [
        `Se importarán ${applicable.length} fila(s) de ${kindLabel(kind).toLowerCase()} en una sola operación.`,
        'Si algo falla, no se aplicará ningún cambio. Después podrás revertir la importación desde el historial.',
      ],
      confirmLabel: 'Importar ahora',
    });
    if (!okConfirm) return;
    busy = true; draw();
    try {
      result = await api.smartImportConfirm({
        kind, duplicateMode,
        filename: preview.filename, format: preview.format, fileSha256: preview.fileSha256,
        columnMapping: preview.columnMapping,
        rows: rows.map((r) => ({ row: r.row, include: r.include, values: r.values })),
      });
      preview = null; rows = []; filePayload = null;
      await refreshOverview();
      toast(`Importación completada: ${result.imported} fila(s) aplicadas`);
    } catch (e) {
      const items = e.items?.length ? ` ${e.items.join(' · ')}` : '';
      toast(`${e.message ?? 'La importación falló'}${items}`, 'error');
      await refreshOverview().catch(() => {});
    } finally {
      busy = false; draw();
    }
  }

  function resultPanel() {
    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Importación completada'),
      h('p', { class: 'panel-sub' },
        `${kindLabel(result.job.kind)}: ${result.imported} fila(s) aplicadas, ${result.skipped} omitidas. `,
        'Queda registrada en el historial y se puede revertir si no hay cambios posteriores que lo impidan.'),
      h('div', { class: 'import-actions' },
        h('button', { class: 'btn', type: 'button', onClick: () => { result = null; draw(); } }, 'Importar otro fichero')));
  }

  // ───── Historial y reversión ─────

  function historyPanel() {
    const jobs = overview.jobs ?? [];
    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Historial de importaciones'),
      h('p', { class: 'panel-sub' }, 'Trazabilidad por empresa: qué se importó, cuándo y con qué resultado.'),
      jobs.length === 0
        ? emptyState({ title: 'Sin importaciones todavía', text: 'Cuando confirmes la primera, aparecerá aquí con opción de revertirla.' })
        : h('div', { class: 'table-wrap' }, h('table', null,
          h('thead', null, h('tr', null,
            ['Fecha', 'Tipo', 'Fichero', 'Estado', 'Filas', 'Aplicadas', 'Omitidas', 'Errores', ''].map((x) => h('th', null, x)))),
          h('tbody', null, jobs.map((job) => {
            const [label, tone] = JOB_STATUS[job.status] ?? [job.status, ''];
            return h('tr', null,
              h('td', null, dateTime(job.createdAt)),
              h('td', null, kindLabel(job.kind)),
              h('td', null, job.filename || '—'),
              h('td', null, h('span', { class: `badge ${tone}` }, label),
                job.errorMessage ? h('div', { class: 'muted small' }, job.errorMessage) : null),
              h('td', { class: 'num' }, String(job.totalRows)),
              h('td', { class: 'num' }, String(job.importedRows)),
              h('td', { class: 'num' }, String(job.skippedRows)),
              h('td', { class: 'num' }, String(job.errorRows)),
              h('td', null, writable && job.status === 'completed'
                ? h('button', {
                  class: 'btn btn-sm btn-ghost', type: 'button', disabled: busy,
                  onClick: () => revertJob(job),
                }, 'Revertir')
                : null));
          })))));
  }

  async function revertJob(job) {
    const okConfirm = await confirmDialog({
      title: 'Revertir importación',
      message: [
        `Se deshará la importación de ${kindLabel(job.kind).toLowerCase()} del ${dateTime(job.createdAt)}.`,
        'Si esos datos se editaron o se usan ya en recetas, compras o ventas, la reversión se bloqueará sin tocar nada.',
      ],
      confirmLabel: 'Revertir',
      danger: true,
    });
    if (!okConfirm) return;
    busy = true; draw();
    try {
      await api.smartImportRevert(job.id);
      await refreshOverview();
      toast('Importación revertida');
    } catch (e) {
      toast(`${e.message ?? 'No se pudo revertir'}${e.items?.length ? ` ${e.items.join(' · ')}` : ''}`, 'error');
    } finally {
      busy = false; draw();
    }
  }

  // ───── Facturas por foto / OCR ─────

  function invoicePanel() {
    const ocr = overview.ocr;
    const fileInput = h('input', {
      class: 'input', type: 'file', accept: 'image/jpeg,image/png,image/webp,application/pdf,.jpg,.jpeg,.png,.webp,.pdf',
      'aria-label': 'Foto o PDF de la factura', disabled: !writable || busy,
    });
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      if (file.size > overview.limits.maxInvoiceBytes) {
        toast(`La factura supera el límite de ${overview.limits.maxInvoiceBytes / (1024 * 1024)} MB`, 'error');
        return;
      }
      busy = true; draw();
      try {
        const res = await api.smartImportUploadInvoice({
          filename: file.name, mimeType: file.type, contentBase64: await fileToBase64(file),
        });
        selectedInvoiceId = res.invoice.id;
        invoiceDraft = res.invoice.reviewed ?? res.invoice.extraction ?? null;
        await refreshOverview();
        toast(ocr.configured
          ? 'Factura leída: revisa los datos antes de confirmar'
          : 'Factura registrada. OCR no configurado: no se ha extraído ningún dato');
      } catch (e) {
        toast(e.message ?? 'No se pudo subir la factura', 'error');
      } finally {
        busy = false; draw();
      }
    });

    const invoices = overview.invoices ?? [];
    const selected = invoices.find((i) => i.id === selectedInvoiceId) ?? null;
    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Facturas mediante fotografía'),
      h('p', { class: 'panel-sub' },
        ocr.configured
          ? `Proveedor OCR configurado (${ocr.provider}). Sube la foto, revisa proveedor, fecha, productos, cantidades, precios e impuestos, vincula cada producto a su ingrediente y confirma. Los precios solo cambian si marcas aplicarlos.`
          : 'OCR no configurado: puedes registrar la factura, pero Brandium no extraerá datos de la foto hasta conectar un proveedor OCR real. No se simula ninguna lectura.'),
      ocr.configured ? null : h('div', { class: 'notice warn', role: 'alert' }, ocr.message),
      writable ? h('div', { class: 'toolbar' }, h('div', { class: 'toolbar-filters' }, fileInput)) : null,
      invoices.length === 0
        ? h('p', { class: 'muted' }, 'Sin facturas registradas todavía.')
        : h('div', { class: 'table-wrap' }, h('table', null,
          h('thead', null, h('tr', null,
            ['Fecha', 'Fichero', 'Estado', 'Proveedor detectado', 'Total', ''].map((x) => h('th', null, x)))),
          h('tbody', null, invoices.map((invoice) => {
            const [label, tone] = INVOICE_STATUS[invoice.status] ?? [invoice.status, ''];
            const data = invoice.reviewed ?? invoice.extraction;
            return h('tr', null,
              h('td', null, dateTime(invoice.createdAt)),
              h('td', null, invoice.filename || '—'),
              h('td', null, h('span', { class: `badge ${tone}` }, label),
                invoice.errorMessage ? h('div', { class: 'muted small' }, invoice.errorMessage) : null),
              h('td', null, data?.supplierName ?? '—'),
              h('td', { class: 'num' }, data?.totalGross ?? '—'),
              h('td', null, data && invoice.status !== 'confirmed'
                ? h('button', {
                  class: 'btn btn-sm btn-ghost', type: 'button',
                  onClick: () => {
                    selectedInvoiceId = invoice.id;
                    invoiceDraft = JSON.parse(JSON.stringify(data));
                    draw();
                  },
                }, 'Revisar')
                : null));
          })))),
      selected && invoiceDraft && selected.status !== 'confirmed'
        ? invoiceReviewPanel(selected)
        : null);
  }

  function invoiceReviewPanel(invoice) {
    const draft = invoiceDraft;
    const textField = (label, key) => {
      const control = textInput(draft[key] ?? '', { 'aria-label': label });
      control.addEventListener('input', () => { draft[key] = control.value || null; });
      return h('label', { class: 'inline-label import-invoice-field' }, label, control);
    };
    const applyPrices = h('input', { type: 'checkbox', 'aria-label': 'Aplicar precios revisados' });
    const createSupplier = h('input', { type: 'checkbox', 'aria-label': 'Crear proveedor si no existe' });
    return h('div', { class: 'import-invoice-review' },
      h('h3', { class: 'panel-title' }, `Revisar factura: ${invoice.filename}`),
      h('p', { class: 'panel-sub' },
        'Corrige cualquier dato mal leído y vincula cada producto con su ingrediente. ',
        'Guardar la revisión no toca precios; solo se actualizan si confirmas marcando «Aplicar precios».'),
      (draft.warnings ?? []).map((w) => h('div', { class: 'notice warn' }, w)),
      h('div', { class: 'toolbar-filters' },
        textField('Proveedor', 'supplierName'),
        textField('CIF/NIF', 'supplierTaxId'),
        textField('Fecha', 'invoiceDate'),
        textField('Nº documento', 'documentNumber'),
        textField('Base sin IVA', 'subtotalNet'),
        textField('Impuestos', 'taxTotal'),
        textField('Total con IVA', 'totalGross')),
      h('div', { class: 'table-wrap import-table-wrap' }, h('table', { class: 'import-table' },
        h('thead', null, h('tr', null,
          ['Producto en factura', 'Cantidad', 'Unidad', 'Precio unit. sin IVA', 'IVA %', 'Ingrediente vinculado']
            .map((x) => h('th', null, x)))),
        h('tbody', null, (draft.lines ?? []).map((line, index) => {
          const cell = (key) => {
            const control = textInput(line[key] ?? '', { 'aria-label': `${key} línea ${index + 1}` });
            control.classList.add('input-sm');
            control.addEventListener('input', () => { line[key] = control.value || null; });
            return control;
          };
          const ingredientSelect = select([
            { value: '', label: '— Sin vincular —' },
            ...ingredients.map((i) => ({ value: i.id, label: i.name })),
          ], line.ingredientId ?? '');
          ingredientSelect.setAttribute('aria-label', `Ingrediente de la línea ${index + 1}`);
          ingredientSelect.addEventListener('change', () => {
            line.ingredientId = ingredientSelect.value || null;
            line.ingredientName = ingredients.find((i) => i.id === line.ingredientId)?.name ?? null;
          });
          return h('tr', null,
            h('td', null, cell('description')),
            h('td', null, cell('quantity')),
            h('td', null, cell('unit')),
            h('td', null, cell('unitPriceNet')),
            h('td', null, cell('vatRatePct')),
            h('td', null, ingredientSelect));
        })))),
      writable
        ? h('div', { class: 'import-actions' },
          h('label', { class: 'chk' }, applyPrices, ' Aplicar precios revisados a los ingredientes vinculados'),
          h('label', { class: 'chk' }, createSupplier, ' Crear el proveedor si no existe'),
          h('button', {
            class: 'btn', type: 'button', disabled: busy,
            onClick: async () => {
              busy = true; draw();
              try {
                await api.smartImportReviewInvoice(invoice.id, draft);
                await refreshOverview();
                toast('Revisión guardada. Aún no se ha tocado ningún precio.');
              } catch (e) {
                toast(e.message ?? 'No se pudo guardar la revisión', 'error');
              } finally { busy = false; draw(); }
            },
          }, 'Guardar revisión'),
          h('button', {
            class: 'btn btn-primary', type: 'button', disabled: busy || invoice.status !== 'reviewed',
            title: invoice.status !== 'reviewed' ? 'Guarda primero la revisión' : '',
            onClick: async () => {
              const okConfirm = await confirmDialog({
                title: 'Confirmar factura',
                message: applyPrices.checked
                  ? 'Se actualizarán los precios de los ingredientes vinculados con los datos revisados. Quedará registrado y se podrá revertir.'
                  : 'Se confirmará la factura sin actualizar ningún precio.',
                confirmLabel: 'Confirmar factura',
              });
              if (!okConfirm) return;
              busy = true; draw();
              try {
                await api.smartImportConfirmInvoice(invoice.id, {
                  applyPrices: applyPrices.checked, createSupplier: createSupplier.checked,
                });
                selectedInvoiceId = null; invoiceDraft = null;
                await refreshOverview();
                toast('Factura confirmada');
              } catch (e) {
                toast(`${e.message ?? 'No se pudo confirmar'}${e.items?.length ? ` ${e.items.join(' · ')}` : ''}`, 'error');
              } finally { busy = false; draw(); }
            },
          }, 'Confirmar factura'))
        : null);
  }

  load();
}
