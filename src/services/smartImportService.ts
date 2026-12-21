import { createHash, randomUUID } from 'node:crypto';
import type { Repository } from '../data/repository.ts';
import {
  SMART_IMPORT_DEFINITIONS, SMART_IMPORT_KIND_LIST, isSmartImportKind, normalizeImportText,
  type SmartImportDefinition, type SmartImportKind,
} from '../imports/definitions.ts';
import { ocrStatus, type InvoiceOcrProvider } from '../imports/ocr.ts';
import type {
  ImportJobItemRecord, ImportJobRecord, InvoiceDraftRecord, InvoiceExtraction,
  InvoiceExtractionLine, ProductCatalogRecord, SmartImportStore,
} from '../imports/store.ts';
import {
  parseCsvTable, parseImportDate, parseImportNumber, parseXlsxTable, SalesImportError,
} from '../sales/importParser.ts';
import type { SaleProductMapping, SalesStore } from '../sales/store.ts';
import { Decimal } from '../shared/engine/decimal.ts';
import {
  areCompatible, convert, UNITS, type UnitCode,
} from '../shared/engine/units.ts';
import { normalizeProductName } from '../shared/sales.ts';
import { hasPermission, type TenantContext } from '../shared/tenancy.ts';
import type {
  Ingredient, IngredientLocationStock, InventoryMovement, Recipe, Supplier,
} from '../shared/types.ts';
import {
  isRecord, LIMITS, validateIngredientInput, VAT_RATES,
} from '../shared/validation.ts';
import { validateSupplierInput } from '../shared/validationPurchasing.ts';
import type { KitchenService } from './kitchenService.ts';
import { buildZip } from './privacyService.ts';
import type { PurchasingService } from './purchasingService.ts';
import { fail, ok, type ServiceResult } from './result.ts';
import type { SalesService } from './salesService.ts';
import type { SettingsService } from './settingsService.ts';
import type { LocationRecord, LocationsStore } from '../locations/store.ts';
import { ensurePrimaryLocation } from '../locations/resolve.ts';
import { currentTenantId } from '../tenancy/context.ts';

/**
 * Importación Inteligente: ingredientes, recetas, productos, proveedores,
 * precios de compra, stock inicial y ventas históricas (reutilizando
 * Brandium Sales), con el proceso subir → analizar → identificar columnas →
 * vista previa editable → validar y confirmar. Nada se inserta sin revisión:
 * la confirmación revalida en servidor las filas editadas y aplica todo en
 * una transacción; si algo falla, no queda nada a medias y el trabajo queda
 * registrado como fallido. Cada importación completada guarda referencias
 * antes/después para poder revertirla con control de conflictos.
 *
 * Facturas por foto: arquitectura OCR preparada, pero sin proveedor real
 * configurado el estado es «OCR no configurado» y no se extrae ni se simula
 * ningún dato. Los precios nunca se actualizan sin confirmación expresa.
 */

export interface SmartImportDeps {
  repo: Repository;
  locations?: LocationsStore;
  store: SmartImportStore;
  salesStore: SalesStore;
  sales: SalesService;
  kitchen: KitchenService;
  purchasing: PurchasingService;
  settings: SettingsService;
  ocrProvider?: InvoiceOcrProvider | undefined;
  now?: () => Date;
  newId?: () => string;
}

export type DuplicateMode = 'skip' | 'update';
export type ImportRowStatus = 'valid' | 'warning' | 'duplicate' | 'error';
export type ImportRowAction = 'create' | 'update' | 'apply' | 'skip' | 'error';

export interface SmartImportRow {
  row: number;
  values: Record<string, string>;
  status: ImportRowStatus;
  action: ImportRowAction;
  errors: string[];
  warnings: string[];
  existingId: string | null;
  existingName: string | null;
  groupKey: string | null;
}

export interface SmartImportPreview {
  kind: SmartImportKind;
  definition: SmartImportDefinition;
  filename: string;
  format: 'csv' | 'xlsx';
  fileSha256: string;
  headers: string[];
  /** Cabecera del fichero → campo Brandium (null = ignorar). */
  columnMapping: Record<string, string | null>;
  unknownColumns: string[];
  unmappedRequiredFields: string[];
  mappingIssues: string[];
  duplicateMode: DuplicateMode;
  total: number;
  valid: number;
  warnings: number;
  duplicates: number;
  errors: number;
  rows: SmartImportRow[];
}

export interface SmartImportConfirmResult {
  job: ImportJobRecord;
  imported: number;
  skipped: number;
  summary: Record<string, unknown>;
}

export interface SetupStep {
  key: string;
  label: string;
  description: string;
  kind: SmartImportKind | null;
  href: string;
  required: boolean;
  done: boolean;
  count: number;
  detail: string;
}

export interface SmartImportOverview {
  definitions: SmartImportDefinition[];
  limits: { maxFileBytes: number; maxRows: number; maxInvoiceBytes: number };
  ocr: ReturnType<typeof ocrStatus>;
  setup: {
    targetMinutes: number;
    progressPct: number;
    completed: number;
    total: number;
    pending: string[];
    steps: SetupStep[];
  };
  counts: Record<string, number>;
  jobs: ImportJobRecord[];
  invoices: InvoiceDraftRecord[];
  products: ProductCatalogRecord[];
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 5_000;
const MAX_COLUMNS = 50;
const MAX_CELL_CHARS = 2_000;
const MAX_INVOICE_BYTES = 10 * 1024 * 1024;
const MAX_INVOICE_LINES = 200;

const dec = (v: string): Decimal => Decimal.parse(v);
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

function decodeBase64(s: string): Uint8Array | null {
  const clean = s.replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) return null;
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function safeFilename(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.split(/[\\/]/).pop()?.trim() ?? '' : '';
  return name.slice(0, 240);
}

const UNIT_ALIASES: Record<string, UnitCode> = {
  kg: 'kg', kilo: 'kg', kilos: 'kg', kilogramo: 'kg', kilogramos: 'kg',
  g: 'g', gr: 'g', gramo: 'g', gramos: 'g',
  l: 'l', lt: 'l', litro: 'l', litros: 'l',
  ml: 'ml', mililitro: 'ml', mililitros: 'ml', cc: 'ml',
  ud: 'ud', uds: 'ud', u: 'ud', unidad: 'ud', unidades: 'ud', pieza: 'ud', piezas: 'ud',
  docena: 'docena', docenas: 'docena', doc: 'docena', dz: 'docena',
};

function parseUnit(raw: string): UnitCode | null {
  return UNIT_ALIASES[normalizeImportText(raw)] ?? null;
}

function parseBoolean(raw: string): boolean | null {
  const v = normalizeImportText(raw);
  if (['si', 's', 'true', '1', 'activo', 'activa', 'yes'].includes(v)) return true;
  if (['no', 'n', 'false', '0', 'inactivo', 'inactiva'].includes(v)) return false;
  return null;
}

function csvCell(value: string): string {
  return /[";\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

interface ReferenceData {
  locations: LocationRecord[];
  locationStock: IngredientLocationStock[];
  ingredients: Ingredient[];
  ingredientByName: Map<string, Ingredient>;
  suppliers: Supplier[];
  supplierByName: Map<string, Supplier>;
  recipes: Recipe[];
  recipeByName: Map<string, Recipe>;
  products: ProductCatalogRecord[];
  productByName: Map<string, ProductCatalogRecord>;
}

interface RawRow {
  row: number;
  values: Record<string, string>;
  include: boolean;
}

export class SmartImportService {
  private readonly d: SmartImportDeps;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: SmartImportDeps) {
    this.d = {
      ...deps,
      locations: deps.locations
        ?? (typeof (deps.repo as Partial<LocationsStore>).listLocations === 'function'
          ? deps.repo as unknown as LocationsStore
          : undefined),
    };
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  private canRead(ctx: TenantContext): boolean {
    return hasPermission(ctx.role, 'business:read');
  }

  private canWrite(ctx: TenantContext): boolean {
    return hasPermission(ctx.role, 'business:write');
  }

  private forbidden(): ServiceResult<never> {
    return fail(403, 'Tu rol no permite importar datos en esta empresa', { code: 'forbidden' });
  }

  private today(): string {
    const n = this.now();
    return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
  }

  private async locationList(): Promise<LocationRecord[]> {
    if (!this.d.locations) return [];
    await ensurePrimaryLocation(this.d.locations, currentTenantId(), { now: this.now, newId: this.newId });
    return this.d.locations.listLocations();
  }

  /** Local de una fila de stock inicial: por nombre; vacío = principal. */
  private resolveImportLocation(
    locations: LocationRecord[], rawName: string | undefined,
  ): { location: LocationRecord | null; error: string | null } {
    const name = (rawName ?? '').trim();
    if (!name) {
      return { location: locations.find((l) => l.isPrimary) ?? locations[0] ?? null, error: null };
    }
    const loc = locations.find((l) => normalizeImportText(l.name) === normalizeImportText(name));
    if (!loc) return { location: null, error: `El local «${name}» no existe en esta empresa` };
    if (!loc.active) return { location: null, error: `El local «${name}» está desactivado` };
    return { location: loc, error: null };
  }

  private async references(): Promise<ReferenceData> {
    const [ingredients, suppliers, recipes, products, locations, locationStock] = await Promise.all([
      this.d.repo.listIngredients(),
      this.d.repo.listSuppliers(),
      this.d.repo.listRecipes(),
      this.d.store.listProducts(),
      this.locationList(),
      this.d.repo.listLocationStock(),
    ]);
    const byName = <T extends { name: string }>(items: T[]): Map<string, T> => {
      const map = new Map<string, T>();
      for (const item of items) {
        const key = normalizeImportText(item.name);
        if (!map.has(key)) map.set(key, item);
      }
      return map;
    };
    return {
      locations, locationStock,
      ingredients, ingredientByName: byName(ingredients),
      suppliers, supplierByName: byName(suppliers),
      recipes, recipeByName: byName(recipes),
      products, productByName: byName(products),
    };
  }

  // ───── Vista general y asistente de configuración inicial ─────

  async overview(ctx: TenantContext): Promise<ServiceResult<SmartImportOverview>> {
    if (!this.canRead(ctx)) return this.forbidden();
    const [refs, settings, jobs, invoices, sales, movements] = await Promise.all([
      this.references(),
      this.d.settings.get(),
      this.d.store.listImportJobs(30),
      this.d.store.listInvoiceDrafts(30),
      this.d.salesStore.listSales(),
      this.d.repo.listMovements({ limit: 1 }),
    ]);
    const completedKinds = new Set(jobs.filter((j) => j.status === 'completed').map((j) => j.kind));
    const pricedRecipes = refs.recipes.filter((r) => r.sellingPriceGross !== null).length;
    const businessDone = Boolean(settings.businessName?.trim());
    const steps: SetupStep[] = [
      {
        key: 'business', label: 'Datos básicos del negocio',
        description: 'Nombre, tipo de establecimiento, moneda, zona horaria e IVA por defecto.',
        kind: null, href: '#/onboarding', required: true, done: businessDone,
        count: businessDone ? 1 : 0,
        detail: businessDone ? settings.businessName : 'Aún sin nombre de negocio',
      },
      {
        key: 'suppliers', label: 'Proveedores',
        description: 'Importa tu lista de proveedores o créalos en Compras.',
        kind: 'suppliers', href: '#/import/suppliers', required: true,
        done: refs.suppliers.length > 0, count: refs.suppliers.length,
        detail: `${refs.suppliers.length} proveedor(es)`,
      },
      {
        key: 'ingredients', label: 'Ingredientes y precios',
        description: 'Materias primas con precio de compra sin IVA y unidades.',
        kind: 'ingredients', href: '#/import/ingredients', required: true,
        done: refs.ingredients.length > 0, count: refs.ingredients.length,
        detail: `${refs.ingredients.length} ingrediente(s)`,
      },
      {
        key: 'recipes', label: 'Recetas / escandallos',
        description: 'Platos con ingredientes, cantidades y precio de venta.',
        kind: 'recipes', href: '#/import/recipes', required: true,
        done: refs.recipes.length > 0 && pricedRecipes > 0, count: refs.recipes.length,
        detail: `${refs.recipes.length} receta(s), ${pricedRecipes} con precio`,
      },
      {
        key: 'products', label: 'Productos de carta / TPV',
        description: 'Nombres vendibles vinculados a sus recetas.',
        kind: 'products', href: '#/import/products', required: false,
        done: refs.products.length > 0, count: refs.products.length,
        detail: `${refs.products.length} producto(s)`,
      },
      {
        key: 'purchase-prices', label: 'Precios de compra actualizados',
        description: 'Refresca precios vigentes sin tocarlos hasta confirmar.',
        kind: 'purchase-prices', href: '#/import/purchase-prices', required: false,
        done: completedKinds.has('purchase-prices'), count: jobs.filter((j) => j.kind === 'purchase-prices' && j.status === 'completed').length,
        detail: completedKinds.has('purchase-prices') ? 'Importación de precios completada' : 'Sin importación de precios todavía',
      },
      {
        key: 'initial-stock', label: 'Stock inicial',
        description: 'Existencias de partida y mínimos para alertas.',
        kind: 'initial-stock', href: '#/import/initial-stock', required: true,
        done: movements.length > 0 || completedKinds.has('initial-stock'),
        count: refs.ingredients.filter((i) => !dec(i.stockBase).isZero()).length,
        detail: `${refs.ingredients.filter((i) => !dec(i.stockBase).isZero()).length} ingrediente(s) con existencias`,
      },
      {
        key: 'sales', label: 'Ventas históricas',
        description: 'Histórico del TPV para rentabilidad por plato.',
        kind: 'sales', href: '#/import/sales', required: false,
        done: sales.length > 0, count: sales.length,
        detail: `${sales.length} registro(s) de venta`,
      },
    ];
    const required = steps.filter((s) => s.required);
    const completed = required.filter((s) => s.done).length;
    return ok({
      definitions: SMART_IMPORT_KIND_LIST,
      limits: { maxFileBytes: MAX_FILE_BYTES, maxRows: MAX_ROWS, maxInvoiceBytes: MAX_INVOICE_BYTES },
      ocr: ocrStatus(this.d.ocrProvider),
      setup: {
        targetMinutes: 20,
        progressPct: Math.round((completed / required.length) * 100),
        completed,
        total: required.length,
        pending: steps.filter((s) => !s.done).map((s) => s.label),
        steps,
      },
      counts: {
        suppliers: refs.suppliers.length,
        ingredients: refs.ingredients.length,
        recipes: refs.recipes.length,
        products: refs.products.length,
        sales: sales.length,
        jobs: jobs.length,
        invoices: invoices.length,
      },
      jobs,
      invoices,
      products: refs.products,
    });
  }

  async listJobs(ctx: TenantContext): Promise<ServiceResult<{ jobs: ImportJobRecord[] }>> {
    if (!this.canRead(ctx)) return this.forbidden();
    return ok({ jobs: await this.d.store.listImportJobs(100) });
  }

  async getJob(ctx: TenantContext, id: string): Promise<ServiceResult<{ job: ImportJobRecord; items: ImportJobItemRecord[] }>> {
    if (!this.canRead(ctx)) return this.forbidden();
    const job = await this.d.store.getImportJob(id);
    if (!job) return fail(404, 'Importación no encontrada');
    return ok({ job, items: await this.d.store.listImportJobItems(id) });
  }

  async listProducts(ctx: TenantContext): Promise<ServiceResult<{ products: ProductCatalogRecord[] }>> {
    if (!this.canRead(ctx)) return this.forbidden();
    return ok({ products: await this.d.store.listProducts() });
  }

  // ───── Plantillas ─────

  templateCsv(kind: SmartImportKind): string {
    const def = SMART_IMPORT_DEFINITIONS[kind];
    const header = def.fields.map((f) => csvCell(f.header)).join(';');
    const example = def.fields.map((f) => csvCell(def.example[f.key] ?? '')).join(';');
    return `﻿${header}\r\n${example}\r\n`;
  }

  templateXlsx(kind: SmartImportKind): Uint8Array {
    const def = SMART_IMPORT_DEFINITIONS[kind];
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const col = (i: number) => String.fromCharCode(65 + i);
    const rowXml = (values: string[], row: number) => `<row r="${row}">`
      + values.map((v, i) => `<c r="${col(i)}${row}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`).join('')
      + '</row>';
    const sheet = rowXml(def.fields.map((f) => f.header), 1)
      + rowXml(def.fields.map((f) => def.example[f.key] ?? ''), 2);
    return buildZip([
      {
        name: '[Content_Types].xml',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
          + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
          + '<Default Extension="xml" ContentType="application/xml"/>'
          + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
          + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
          + '</Types>',
      },
      {
        name: '_rels/.rels',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
          + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
          + '</Relationships>',
      },
      {
        name: 'xl/workbook.xml',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
          + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
          + `<sheets><sheet name="${esc(def.label.slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
          + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
          + '</Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
          + `<sheetData>${sheet}</sheetData></worksheet>`,
      },
    ]);
  }

  // ───── Paso 1-4: subir, analizar, identificar columnas, vista previa ─────

  private duplicateMode(raw: unknown): DuplicateMode {
    return raw === 'update' ? 'update' : 'skip';
  }

  private async detectMapping(
    kind: SmartImportKind,
    headers: string[],
    explicit: unknown,
  ): Promise<{ mapping: Record<string, string | null>; issues: string[] }> {
    const def = SMART_IMPORT_DEFINITIONS[kind];
    const fieldKeys = new Set(def.fields.map((f) => f.key));
    const explicitMap = new Map<string, string | null>();
    if (isRecord(explicit)) {
      for (const [header, field] of Object.entries(explicit)) {
        explicitMap.set(header, typeof field === 'string' && fieldKeys.has(field) ? field : null);
      }
    } else if (Array.isArray(explicit)) {
      for (const item of explicit) {
        if (isRecord(item) && typeof item.header === 'string') {
          explicitMap.set(item.header, typeof item.fieldKey === 'string' && fieldKeys.has(item.fieldKey) ? item.fieldKey : null);
        }
      }
    }
    const saved = new Map(
      (await this.d.store.listColumnMappings(kind))
        .filter((m) => fieldKeys.has(m.fieldKey))
        .map((m) => [m.normalizedHeader, m.fieldKey]),
    );
    const aliasToField = new Map<string, string>();
    for (const field of def.fields) {
      aliasToField.set(normalizeImportText(field.header), field.key);
      aliasToField.set(normalizeImportText(field.key), field.key);
      aliasToField.set(normalizeImportText(field.label), field.key);
      for (const alias of field.aliases) aliasToField.set(normalizeImportText(alias), field.key);
    }
    const mapping: Record<string, string | null> = {};
    const used = new Map<string, string>();
    const issues: string[] = [];
    for (const header of headers) {
      const normalized = normalizeImportText(header);
      let field: string | null;
      if (explicitMap.has(header)) field = explicitMap.get(header) ?? null;
      else if (saved.has(normalized)) field = saved.get(normalized) ?? null;
      else field = aliasToField.get(normalized) ?? null;
      if (field && used.has(field)) {
        issues.push(`Las columnas «${used.get(field)}» y «${header}» apuntan al mismo campo; se usa la primera.`);
        field = null;
      }
      if (field) used.set(field, header);
      mapping[header] = field;
    }
    return { mapping, issues };
  }

  async preview(ctx: TenantContext, input: unknown): Promise<ServiceResult<SmartImportPreview>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    if (!isRecord(input) || !isSmartImportKind(input.kind)) {
      return fail(400, 'Tipo de importación no válido');
    }
    const kind = input.kind;
    const filename = safeFilename(input.filename);
    let bytes: Uint8Array | null = null;
    let text: string | null = null;
    if (typeof input.contentBase64 === 'string' && input.contentBase64 !== '') {
      bytes = decodeBase64(input.contentBase64);
      if (!bytes) return fail(400, 'El contenido del fichero no es válido (base64)');
    } else if (typeof input.content === 'string' && input.content !== '') {
      text = input.content;
      bytes = new TextEncoder().encode(text);
    } else {
      return fail(400, 'Sube un fichero CSV o XLSX');
    }
    if (bytes.length === 0) return fail(400, 'El fichero está vacío');
    if (bytes.length > MAX_FILE_BYTES) {
      return fail(400, `El fichero supera el límite de ${MAX_FILE_BYTES / (1024 * 1024)} MB`);
    }
    const lowerName = filename.toLowerCase();
    const formatRaw = typeof input.format === 'string' ? input.format.toLowerCase() : '';
    if (formatRaw && formatRaw !== 'csv' && formatRaw !== 'xlsx') {
      return fail(400, 'El formato debe ser csv o xlsx');
    }
    const isZip = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    const format: 'csv' | 'xlsx' = formatRaw === 'xlsx' || lowerName.endsWith('.xlsx') || isZip ? 'xlsx' : 'csv';
    if (lowerName && !lowerName.endsWith('.csv') && !lowerName.endsWith('.xlsx') && !lowerName.endsWith('.txt')) {
      return fail(400, 'Solo se aceptan ficheros .csv o .xlsx');
    }
    if (format === 'xlsx' && !isZip) return fail(400, 'El fichero no es un XLSX válido');
    if (format === 'csv' && isZip) return fail(400, 'El fichero parece un XLSX, no un CSV');
    if (format === 'csv' && bytes.includes(0)) return fail(400, 'El CSV contiene datos binarios no válidos');

    let table;
    try {
      if (format === 'xlsx') {
        table = parseXlsxTable(bytes);
      } else {
        const decoded = text ?? new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        table = parseCsvTable(decoded);
      }
    } catch (err) {
      if (err instanceof SalesImportError) return fail(400, err.message);
      if (err instanceof TypeError) return fail(400, 'El CSV no está en UTF-8 válido');
      throw err;
    }
    if (table.headers.length === 0 || table.headers.every((h) => h.trim() === '')) {
      return fail(400, 'El fichero no tiene cabecera');
    }
    if (table.headers.length > MAX_COLUMNS) {
      return fail(400, `El fichero supera el límite de ${MAX_COLUMNS} columnas`);
    }
    if (table.rows.length === 0) return fail(400, 'El fichero no tiene filas de datos');
    if (table.rows.length > MAX_ROWS) {
      return fail(400, `El fichero supera el límite de ${MAX_ROWS} filas`);
    }
    for (const row of table.rows) {
      if (row.cells.some((c) => c.length > MAX_CELL_CHARS)) {
        return fail(400, `La fila ${row.row} tiene una celda demasiado larga`);
      }
    }

    const headers = table.headers.map((h, i) => h.trim() || `Columna ${i + 1}`);
    const { mapping, issues } = await this.detectMapping(kind, headers, input.columnMapping);
    const fieldIndex = new Map<string, number>();
    headers.forEach((header, idx) => {
      const field = mapping[header];
      if (field && !fieldIndex.has(field)) fieldIndex.set(field, idx);
    });
    const rawRows: RawRow[] = table.rows.map(({ row, cells }) => {
      const values: Record<string, string> = {};
      for (const field of SMART_IMPORT_DEFINITIONS[kind].fields) {
        const idx = fieldIndex.get(field.key);
        values[field.key] = idx === undefined ? '' : (cells[idx] ?? '').trim();
      }
      return { row, values, include: true };
    });
    const duplicateMode = this.duplicateMode(input.duplicateMode);
    const rows = await this.validateRows(ctx, kind, rawRows, duplicateMode);
    const def = SMART_IMPORT_DEFINITIONS[kind];
    return ok({
      kind,
      definition: def,
      filename,
      format,
      fileSha256: sha256(bytes),
      headers,
      columnMapping: mapping,
      unknownColumns: headers.filter((h) => mapping[h] === null),
      unmappedRequiredFields: def.fields
        .filter((f) => f.required && !fieldIndex.has(f.key))
        .map((f) => f.label),
      mappingIssues: issues,
      duplicateMode,
      total: rows.length,
      valid: rows.filter((r) => r.status === 'valid' || r.status === 'warning').length,
      warnings: rows.reduce((n, r) => n + r.warnings.length, 0),
      duplicates: rows.filter((r) => r.status === 'duplicate').length,
      errors: rows.filter((r) => r.status === 'error').length,
      rows,
    });
  }

  /** Revalida filas editadas sin fichero (paso 4 → 5 y correcciones en pantalla). */
  async validateEdited(ctx: TenantContext, input: unknown): Promise<ServiceResult<{ rows: SmartImportRow[] }>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    if (!isRecord(input) || !isSmartImportKind(input.kind)) return fail(400, 'Tipo de importación no válido');
    const rawRows = this.readRawRows(input.rows);
    if (!rawRows) return fail(400, 'Filas no válidas o demasiadas');
    return ok({ rows: await this.validateRows(ctx, input.kind, rawRows, this.duplicateMode(input.duplicateMode)) });
  }

  private readRawRows(raw: unknown): RawRow[] | null {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ROWS) return null;
    const rows: RawRow[] = [];
    for (const [index, item] of raw.entries()) {
      if (!isRecord(item) || !isRecord(item.values)) return null;
      const values: Record<string, string> = {};
      for (const [key, value] of Object.entries(item.values)) {
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return null;
        const text = String(value);
        if (text.length > MAX_CELL_CHARS) return null;
        values[key] = text;
      }
      const row = Number.isInteger(item.row) && Number(item.row) >= 1 ? Number(item.row) : index + 2;
      rows.push({ row, values, include: item.include !== false });
    }
    return rows;
  }

  private normalizeValues(
    kind: SmartImportKind,
    raw: Record<string, string>,
    errors: string[],
  ): Record<string, string> {
    const values: Record<string, string> = {};
    for (const field of SMART_IMPORT_DEFINITIONS[kind].fields) {
      const original = (raw[field.key] ?? '').trim();
      values[field.key] = original;
      if (original === '') {
        if (field.required) errors.push(`Falta ${field.label.toLowerCase()}`);
        continue;
      }
      if (field.type === 'decimal') {
        const parsed = parseImportNumber(original);
        if (parsed === null) errors.push(`${field.label} debe ser un número`);
        else values[field.key] = parsed;
      } else if (field.type === 'integer') {
        const parsed = parseImportNumber(original);
        if (parsed === null || !/^-?\d+$/.test(parsed)) errors.push(`${field.label} debe ser un número entero`);
        else values[field.key] = parsed;
      } else if (field.type === 'unit') {
        const unit = parseUnit(original);
        if (!unit) errors.push(`${field.label} no es válida (usa kg, g, l, ml, ud o docena)`);
        else values[field.key] = unit;
      } else if (field.type === 'date') {
        const date = parseImportDate(original);
        if (!date) errors.push(`${field.label} no es válida (YYYY-MM-DD o DD/MM/YYYY)`);
        else values[field.key] = date;
      } else if (field.type === 'boolean') {
        const bool = parseBoolean(original);
        if (bool === null) errors.push(`${field.label} debe ser sí o no`);
        else values[field.key] = bool ? 'sí' : 'no';
      } else if (field.type === 'select') {
        const normalized = normalizeImportText(original);
        const aliases: Record<string, string> = {
          venta: 'sale', sale: 'sale', devolucion: 'return', return: 'return',
          fijar: 'set', set: 'set', establecer: 'set', sumar: 'add', add: 'add', anadir: 'add',
        };
        const value = aliases[normalized] ?? original;
        if (field.options && !field.options.some((o) => o.value === value)) {
          errors.push(`${field.label} no es válido`);
        } else values[field.key] = value;
      }
    }
    return values;
  }

  private decimalInRange(
    values: Record<string, string>, key: string, label: string,
    errors: string[], opts: { min?: string; minExclusive?: boolean; max?: string; maxExclusive?: boolean },
  ): void {
    const raw = values[key] ?? '';
    if (raw === '' || parseImportNumber(raw) === null) return;
    const value = dec(raw);
    if (opts.min !== undefined && (opts.minExclusive ? value.lte(opts.min) : value.lt(opts.min))) {
      errors.push(opts.minExclusive ? `${label} debe ser mayor que ${opts.min}` : `${label} no puede ser menor que ${opts.min}`);
    }
    if (opts.max !== undefined && (opts.maxExclusive ? value.gte(opts.max) : value.gt(opts.max))) {
      errors.push(opts.maxExclusive ? `${label} debe ser menor que ${opts.max}` : `${label} no puede superar ${opts.max}`);
    }
  }

  private async validateRows(
    ctx: TenantContext,
    kind: SmartImportKind,
    rawRows: RawRow[],
    duplicateMode: DuplicateMode,
  ): Promise<SmartImportRow[]> {
    if (kind === 'sales') return this.validateSalesRows(ctx, rawRows);
    const refs = await this.references();
    const rows: SmartImportRow[] = rawRows.map((raw) => {
      const errors: string[] = [];
      const values = this.normalizeValues(kind, raw.values, errors);
      return {
        row: raw.row, values, status: 'valid' as ImportRowStatus,
        action: 'create' as ImportRowAction, errors, warnings: [],
        existingId: null, existingName: null, groupKey: null,
      };
    });
    const seen = new Map<string, number>();
    const markDuplicateInFile = (row: SmartImportRow, key: string, label: string): boolean => {
      if (!key) return false;
      const first = seen.get(key);
      if (first !== undefined) {
        row.status = 'duplicate';
        row.action = 'skip';
        row.errors.push(`Repetido en el fichero: ${label} ya aparece en la fila ${first}`);
        return true;
      }
      seen.set(key, row.row);
      return false;
    };
    const markExisting = (
      row: SmartImportRow, existing: { id: string; name: string } | undefined, label: string,
    ): void => {
      if (!existing) return;
      row.existingId = existing.id;
      row.existingName = existing.name;
      if (duplicateMode === 'update') {
        row.action = 'update';
        row.warnings.push(`${label} ya existe: se actualizará si confirmas`);
      } else {
        row.status = 'duplicate';
        row.action = 'skip';
        row.errors.push(`${label} ya existe: se omite (elige «actualizar» para sobrescribir)`);
      }
    };

    for (const row of rows) {
      const v = row.values;
      if (kind === 'suppliers') {
        const validation = validateSupplierInput({
          name: v.name, taxId: v.taxId || null, contactName: v.contactName || null,
          phone: v.phone || null, email: v.email || null, address: v.address || null,
          notes: v.notes ?? '', active: v.active === '' ? true : v.active === 'sí',
        });
        if (!validation.ok) row.errors.push(...Object.values(validation.errors));
        const nameKey = normalizeImportText(v.name ?? '');
        const taxKey = (v.taxId ?? '').replace(/[\s-]/g, '').toUpperCase();
        if (!markDuplicateInFile(row, nameKey ? `supplier:${nameKey}` : '', 'el proveedor')
          && taxKey) markDuplicateInFile(row, `supplier-tax:${taxKey}`, 'el CIF/NIF');
        markExisting(row,
          refs.supplierByName.get(nameKey)
            ?? refs.suppliers.find((s) => taxKey && s.taxId?.replace(/[\s-]/g, '').toUpperCase() === taxKey),
          'El proveedor');
      } else if (kind === 'ingredients') {
        this.decimalInRange(v, 'purchasePrice', 'El precio de compra', row.errors, { min: '0', max: String(LIMITS.priceMax) });
        this.decimalInRange(v, 'purchaseQuantity', 'La cantidad comprada', row.errors, { min: '0', minExclusive: true, max: String(LIMITS.quantityMax) });
        this.decimalInRange(v, 'wastePct', 'La merma', row.errors, { min: '0', max: '100', maxExclusive: true });
        const purchaseUnit = parseUnit(v.purchaseUnit ?? '');
        const consumptionUnit = parseUnit(v.consumptionUnit ?? '');
        if (purchaseUnit && consumptionUnit && !areCompatible(purchaseUnit, consumptionUnit)) {
          row.errors.push('Unidad incorrecta: compra y consumo deben ser del mismo tipo; no se convierte peso↔volumen sin densidad');
        }
        if ((v.name ?? '').length > LIMITS.nameMax) row.errors.push('El nombre es demasiado largo');
        if ((v.category ?? '').length > LIMITS.categoryMax) row.errors.push('La categoría es demasiado larga');
        if (v.supplierName && !refs.supplierByName.has(normalizeImportText(v.supplierName))) {
          row.warnings.push(`El proveedor «${v.supplierName}» no existe: quedará como texto sin enlazar`);
        }
        markDuplicateInFile(row, `ingredient:${normalizeImportText(v.name ?? '')}`, 'el ingrediente');
        markExisting(row, refs.ingredientByName.get(normalizeImportText(v.name ?? '')), 'El ingrediente');
      } else if (kind === 'products') {
        this.decimalInRange(v, 'sellingPriceGross', 'El precio de venta', row.errors, { min: '0', max: String(LIMITS.priceMax) });
        if (v.vatRatePct && !(VAT_RATES as readonly string[]).includes(v.vatRatePct)) {
          row.errors.push(`El IVA debe ser uno de: ${VAT_RATES.join(' %, ')} %`);
        }
        if ((v.name ?? '').length > 160) row.errors.push('El producto supera 160 caracteres');
        if (v.recipeName && !refs.recipeByName.has(normalizeImportText(v.recipeName))) {
          row.warnings.push(`La receta «${v.recipeName}» no existe: el producto quedará sin vincular`);
        }
        markDuplicateInFile(row, `product:${normalizeImportText(v.name ?? '')}`, 'el producto');
        markExisting(row, refs.productByName.get(normalizeImportText(v.name ?? '')), 'El producto');
      } else if (kind === 'purchase-prices') {
        row.action = 'apply';
        const ingredient = refs.ingredientByName.get(normalizeImportText(v.ingredientName ?? ''));
        if (v.ingredientName && !ingredient) row.errors.push(`El ingrediente «${v.ingredientName}» no existe`);
        if (ingredient) { row.existingId = ingredient.id; row.existingName = ingredient.name; }
        this.decimalInRange(v, 'purchasePrice', 'El precio de compra', row.errors, { min: '0', max: String(LIMITS.priceMax) });
        this.decimalInRange(v, 'purchaseQuantity', 'La cantidad comprada', row.errors, { min: '0', minExclusive: true, max: String(LIMITS.quantityMax) });
        this.decimalInRange(v, 'wastePct', 'La merma', row.errors, { min: '0', max: '100', maxExclusive: true });
        const purchaseUnit = parseUnit(v.purchaseUnit ?? '');
        const consumptionUnit = v.consumptionUnit ? parseUnit(v.consumptionUnit) : ingredient?.consumptionUnit;
        if (purchaseUnit && consumptionUnit && !areCompatible(purchaseUnit, consumptionUnit)) {
          row.errors.push('Unidad incorrecta: no se convierte peso↔volumen sin densidad válida');
        }
        if (ingredient && purchaseUnit && !areCompatible(purchaseUnit, ingredient.purchaseUnit)) {
          row.errors.push(`La unidad no es compatible con la compra actual del ingrediente (${ingredient.purchaseUnit})`);
        }
        if (v.supplierName && !refs.supplierByName.has(normalizeImportText(v.supplierName))) {
          row.warnings.push(`El proveedor «${v.supplierName}» no existe: quedará como texto sin enlazar`);
        }
        if (v.effectiveDate && v.effectiveDate > this.today()) row.errors.push('La fecha del precio es futura');
        markDuplicateInFile(row, `price:${normalizeImportText(v.ingredientName ?? '')}`, 'el precio del ingrediente');
        if (ingredient && row.errors.length === 0 && purchaseUnit
          && dec(v.purchasePrice ?? '0').eq(ingredient.purchasePrice)
          && dec(v.purchaseQuantity ?? '0').eq(ingredient.purchaseQuantity)
          && purchaseUnit === ingredient.purchaseUnit
          && (!v.wastePct || dec(v.wastePct).eq(ingredient.wastePct))) {
          row.status = 'duplicate';
          row.action = 'skip';
          row.warnings.push('El precio ya es el vigente: no hay nada que actualizar');
        }
      } else if (kind === 'initial-stock') {
        row.action = 'apply';
        const ingredient = refs.ingredientByName.get(normalizeImportText(v.ingredientName ?? ''));
        if (v.ingredientName && !ingredient) row.errors.push(`El ingrediente «${v.ingredientName}» no existe`);
        if (ingredient) { row.existingId = ingredient.id; row.existingName = ingredient.name; }
        const mode = v.mode || 'set';
        v.mode = mode;
        this.decimalInRange(v, 'quantity', 'La cantidad', row.errors, {
          min: '0', minExclusive: mode === 'add', max: String(LIMITS.quantityMax),
        });
        this.decimalInRange(v, 'minStock', 'El stock mínimo', row.errors, { min: '0', max: String(LIMITS.quantityMax) });
        const unit = parseUnit(v.unit ?? '');
        const minUnit = v.minStockUnit ? parseUnit(v.minStockUnit) : unit;
        if (ingredient && unit && !areCompatible(unit, ingredient.purchaseUnit)) {
          row.errors.push(`Unidad incorrecta para «${ingredient.name}»: su inventario es en ${UNITS[ingredient.purchaseUnit].label.toLowerCase()}; no se convierte peso↔volumen sin densidad`);
        }
        if (ingredient && minUnit && !areCompatible(minUnit, ingredient.purchaseUnit)) {
          row.errors.push('La unidad del stock mínimo no es compatible con el ingrediente');
        }
        const { location, error: locationError } = this.resolveImportLocation(refs.locations, v.locationName);
        if (locationError) row.errors.push(locationError);
        const currentAtLocation = ingredient && location
          ? refs.locationStock.find((x) => x.ingredientId === ingredient.id && x.locationId === location.id)
          : undefined;
        if (ingredient && mode === 'set' && currentAtLocation && !dec(currentAtLocation.stockBase).isZero()) {
          row.warnings.push(`Ya hay existencias en ${location?.name ?? 'ese local'}: «fijar» dejará su stock en la cantidad indicada`);
        }
        markDuplicateInFile(row,
          `stock:${normalizeImportText(v.ingredientName ?? '')}:${location?.id ?? normalizeImportText(v.locationName ?? '')}`,
          'el stock del ingrediente en ese local');
      } else if (kind === 'recipes') {
        row.groupKey = normalizeImportText(v.recipeName ?? '');
        this.decimalInRange(v, 'servings', 'Las raciones', row.errors, { min: '1', max: String(LIMITS.servingsMax) });
        if (v.vatRatePct && !(VAT_RATES as readonly string[]).includes(v.vatRatePct)) {
          row.errors.push(`El IVA debe ser uno de: ${VAT_RATES.join(' %, ')} %`);
        }
        this.decimalInRange(v, 'sellingPriceGross', 'El precio de venta', row.errors, { min: '0', max: String(LIMITS.priceMax) });
        this.decimalInRange(v, 'targetFoodCostPct', 'El Food Cost objetivo', row.errors, { min: '0', minExclusive: true, max: '100' });
        this.decimalInRange(v, 'quantity', 'La cantidad', row.errors, { min: '0', minExclusive: true, max: String(LIMITS.quantityMax) });
        const ingredient = refs.ingredientByName.get(normalizeImportText(v.ingredientName ?? ''));
        if (v.ingredientName && !ingredient) {
          row.errors.push(`Receta incompleta: el ingrediente «${v.ingredientName}» no existe`);
        }
        const unit = parseUnit(v.unit ?? '');
        if (ingredient && unit && !areCompatible(unit, ingredient.consumptionUnit)) {
          row.errors.push(`Unidad incorrecta para «${ingredient.name}»: no es compatible con su unidad de consumo (${ingredient.consumptionUnit})`);
        }
        if (!v.sellingPriceGross) row.warnings.push('Sin precio de venta no habrá Food Cost ni margen');
      }
    }

    if (kind === 'recipes') this.validateRecipeGroups(rows, refs, duplicateMode);

    for (const row of rows) {
      row.errors = [...new Set(row.errors)];
      row.warnings = [...new Set(row.warnings)];
      if (row.errors.length > 0 && row.status !== 'duplicate') {
        row.status = 'error';
        row.action = 'error';
      } else if (row.status !== 'duplicate' && row.warnings.length > 0) {
        row.status = 'warning';
      }
    }
    return rows;
  }

  private validateRecipeGroups(rows: SmartImportRow[], refs: ReferenceData, duplicateMode: DuplicateMode): void {
    const groups = new Map<string, SmartImportRow[]>();
    for (const row of rows) {
      const key = row.groupKey ?? '';
      if (!key) continue;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const headerKeys = ['category', 'servings', 'vatRatePct', 'sellingPriceGross', 'description', 'targetFoodCostPct'];
    for (const [key, group] of groups) {
      const first = group[0]!;
      for (const row of group.slice(1)) {
        for (const field of headerKeys) {
          const a = first.values[field] ?? '';
          const b = row.values[field] ?? '';
          const same = a === b || (a !== '' && b !== ''
            && parseImportNumber(a) !== null && parseImportNumber(b) !== null
            && dec(parseImportNumber(a)!).eq(parseImportNumber(b)!));
          if (!same) row.errors.push(`Receta incompleta o contradictoria: «${field}» no coincide con la fila ${first.row} del mismo plato`);
        }
      }
      const seenIngredients = new Map<string, number>();
      for (const row of group) {
        const ingredientKey = normalizeImportText(row.values.ingredientName ?? '');
        if (!ingredientKey) continue;
        const previous = seenIngredients.get(ingredientKey);
        if (previous !== undefined) {
          row.errors.push(`Ingrediente repetido en la receta (ya está en la fila ${previous}); suma las cantidades`);
        } else seenIngredients.set(ingredientKey, row.row);
      }
      if (group.length > LIMITS.linesMax) {
        for (const row of group) row.errors.push(`La receta supera ${LIMITS.linesMax} ingredientes`);
      }
      const existing = refs.recipeByName.get(key);
      if (existing) {
        for (const row of group) {
          row.existingId = existing.id;
          row.existingName = existing.name;
          if (duplicateMode === 'update') {
            row.action = 'update';
            row.warnings.push('La receta ya existe: se sustituirá su escandallo si confirmas');
          } else {
            row.status = 'duplicate';
            row.action = 'skip';
            row.errors.push('La receta ya existe: se omite (elige «actualizar» para sustituirla)');
          }
        }
      }
    }
  }

  private salesCsv(rows: RawRow[]): string {
    const header = 'fecha;producto;unidades;precio;iva_pct;descuento_pct;tipo;id_externo;receta';
    const lines = rows.map(({ values }) => [
      values.date ?? '', values.productName ?? '', values.quantity ?? '',
      values.unitPriceGross ?? '', values.vatRatePct ?? '', values.discountPct ?? '',
      values.kind ?? '', values.externalId ?? '', values.recipeName ?? '',
    ].map(csvCell).join(';'));
    return `${header}\r\n${lines.join('\r\n')}\r\n`;
  }

  private async validateSalesRows(ctx: TenantContext, rawRows: RawRow[]): Promise<SmartImportRow[]> {
    const preview = await this.d.sales.importPreview(ctx, {
      filename: 'ventas-historicas.csv', format: 'csv', content: this.salesCsv(rawRows),
    });
    if (!preview.ok) {
      return rawRows.map((raw) => ({
        row: raw.row, values: { ...raw.values }, status: 'error' as ImportRowStatus,
        action: 'error' as ImportRowAction, errors: [preview.error], warnings: [],
        existingId: null, existingName: null, groupKey: null,
      }));
    }
    return rawRows.map((raw, index) => {
      const salesRow = preview.value.rows[index];
      const values = { ...raw.values };
      if (salesRow?.data) {
        values.date = salesRow.data.date;
        values.productName = salesRow.data.productName;
        values.quantity = salesRow.data.quantity;
        values.unitPriceGross = salesRow.data.unitPriceGross;
        values.vatRatePct = salesRow.data.vatRatePct;
        values.discountPct = salesRow.data.discountPct;
        values.kind = salesRow.data.kind;
        values.externalId = salesRow.data.externalId ?? '';
      }
      const status: ImportRowStatus = salesRow?.status === 'valid'
        ? (salesRow.warnings.length ? 'warning' : 'valid')
        : salesRow?.status === 'duplicate' ? 'duplicate' : 'error';
      return {
        row: raw.row, values, status,
        action: status === 'duplicate' ? 'skip' : status === 'error' ? 'error' : 'apply',
        errors: salesRow?.errors ?? ['Fila no válida'],
        warnings: salesRow?.warnings ?? [],
        existingId: salesRow?.recipeId ?? null,
        existingName: salesRow?.recipeName ?? null,
        groupKey: null,
      };
    });
  }

  // ───── Paso 5: validar y confirmar (todo o nada, con trazabilidad) ─────

  private jobBase(
    ctx: TenantContext, kind: SmartImportKind, filename: string,
    format: ImportJobRecord['format'], fileSha256: string | null,
  ): ImportJobRecord {
    const stamp = this.now().toISOString();
    return {
      id: this.newId(), tenantId: ctx.tenantId, kind, status: 'failed', filename, format,
      fileSha256, totalRows: 0, importedRows: 0, skippedRows: 0, errorRows: 0,
      duplicateRows: 0, warningCount: 0, summary: {}, errorMessage: null,
      createdBy: ctx.userId, createdAt: stamp, completedAt: null,
      revertedAt: null, revertedBy: null,
    };
  }

  private async recordFailedJob(job: ImportJobRecord): Promise<void> {
    try {
      await this.d.store.createImportJob(job);
    } catch {
      // La trazabilidad del fallo no debe ocultar el error original.
    }
  }

  async confirm(ctx: TenantContext, input: unknown): Promise<ServiceResult<SmartImportConfirmResult>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    if (!isRecord(input) || !isSmartImportKind(input.kind)) {
      return fail(400, 'Tipo de importación no válido');
    }
    const kind = input.kind;
    const rawRows = this.readRawRows(input.rows);
    if (!rawRows) return fail(400, 'Filas no válidas o demasiadas');
    const filename = safeFilename(input.filename);
    const formatRaw = typeof input.format === 'string' ? input.format.toLowerCase() : '';
    const format: ImportJobRecord['format'] = formatRaw === 'xlsx' ? 'xlsx' : formatRaw === 'csv' ? 'csv' : 'manual';
    const fileSha256 = typeof input.fileSha256 === 'string' && /^[0-9a-f]{64}$/.test(input.fileSha256)
      ? input.fileSha256 : null;
    const duplicateMode = this.duplicateMode(input.duplicateMode);
    const job = this.jobBase(ctx, kind, filename, format, fileSha256);
    job.totalRows = rawRows.length;

    const validated = await this.validateRows(ctx, kind, rawRows, duplicateMode);
    const included = validated.filter((_, i) => rawRows[i]?.include !== false);
    const excluded = validated.length - included.length;
    job.errorRows = included.filter((r) => r.status === 'error').length;
    job.duplicateRows = included.filter((r) => r.status === 'duplicate').length;
    job.warningCount = included.reduce((n, r) => n + r.warnings.length, 0);
    job.skippedRows = excluded + included.filter((r) => r.action === 'skip').length;

    const blocking = included.filter((r) => r.status === 'error');
    if (blocking.length > 0) {
      job.errorMessage = 'La importación no se aplicó: hay filas con errores por corregir';
      job.summary = { duplicateMode, blockingRows: blocking.map((r) => r.row) };
      await this.recordFailedJob(job);
      return fail(400, job.errorMessage, {
        items: blocking.slice(0, 20).map((r) => `Fila ${r.row}: ${r.errors.join('; ')}`),
      });
    }
    const applicable = included.filter((r) => r.action !== 'skip');
    if (applicable.length === 0) {
      job.errorMessage = 'No hay filas aplicables: todas están omitidas o duplicadas';
      job.summary = { duplicateMode };
      await this.recordFailedJob(job);
      return fail(400, job.errorMessage);
    }

    try {
      const summary = await this.d.repo.transaction(async () => {
        job.status = 'completed';
        job.completedAt = this.now().toISOString();
        await this.d.store.createImportJob(job);
        const result = await this.applyRows(ctx, kind, job, applicable);
        job.importedRows = result.importedRows;
        job.skippedRows += result.skippedRows;
        job.summary = { duplicateMode, ...result.summary };
        await this.saveColumnMappings(ctx, kind, input.columnMapping);
        await this.d.store.updateImportJob(job);
        return result.summary;
      });
      return ok({ job, imported: job.importedRows, skipped: job.skippedRows, summary });
    } catch (err) {
      const failed = {
        ...job, status: 'failed' as const, completedAt: null, importedRows: 0,
        errorMessage: 'La importación falló y se revirtió entera: no se aplicó ningún cambio',
        summary: { duplicateMode, cause: err instanceof Error ? err.message.slice(0, 300) : 'Error desconocido' },
      };
      await this.recordFailedJob(failed);
      return fail(409, failed.errorMessage, { items: [failed.summary.cause as string] });
    }
  }

  private async saveColumnMappings(
    ctx: TenantContext, kind: SmartImportKind, raw: unknown,
  ): Promise<void> {
    if (!isRecord(raw)) return;
    const fieldKeys = new Set(SMART_IMPORT_DEFINITIONS[kind].fields.map((f) => f.key));
    const stamp = this.now().toISOString();
    for (const [header, field] of Object.entries(raw)) {
      if (typeof field !== 'string' || !fieldKeys.has(field)) continue;
      const cleanHeader = header.trim().slice(0, 240);
      if (!cleanHeader) continue;
      await this.d.store.upsertColumnMapping({
        id: this.newId(), tenantId: ctx.tenantId, kind, header: cleanHeader,
        normalizedHeader: normalizeImportText(cleanHeader), fieldKey: field,
        createdAt: stamp, updatedAt: stamp,
      });
    }
  }

  private async addItem(
    ctx: TenantContext, job: ImportJobRecord, row: number | null,
    entityType: string, entityId: string, action: ImportJobItemRecord['action'],
    before: Record<string, unknown> | null, after: Record<string, unknown> | null,
  ): Promise<void> {
    await this.d.store.createImportJobItem({
      id: this.newId(), tenantId: ctx.tenantId, jobId: job.id, rowNumber: row,
      entityType, entityId, action, before, after, createdAt: this.now().toISOString(),
    });
  }

  private async applyRows(
    ctx: TenantContext, kind: SmartImportKind, job: ImportJobRecord, rows: SmartImportRow[],
  ): Promise<{ importedRows: number; skippedRows: number; summary: Record<string, unknown> }> {
    const refs = await this.references();
    let created = 0;
    let updated = 0;
    let applied = 0;

    if (kind === 'suppliers') {
      for (const row of rows) {
        const v = row.values;
        const input = {
          name: v.name, taxId: v.taxId || null, contactName: v.contactName || null,
          phone: v.phone || null, email: v.email || null, address: v.address || null,
          notes: v.notes ?? '', active: v.active === '' ? true : v.active === 'sí',
        };
        if (row.action === 'update' && row.existingId) {
          const before = await this.d.repo.getSupplier(row.existingId);
          const result = await this.d.purchasing.updateSupplier(row.existingId, input);
          if (!result.ok) throw new Error(`Fila ${row.row}: ${result.error}`);
          updated++;
          await this.addItem(ctx, job, row.row, 'supplier', row.existingId, 'update',
            before as unknown as Record<string, unknown>, result.value as unknown as Record<string, unknown>);
        } else {
          const result = await this.d.purchasing.createSupplier(input);
          if (!result.ok) throw new Error(`Fila ${row.row}: ${result.error}`);
          created++;
          await this.addItem(ctx, job, row.row, 'supplier', result.value.id, 'create',
            null, result.value as unknown as Record<string, unknown>);
        }
      }
      return { importedRows: rows.length, skippedRows: 0, summary: { created, updated } };
    }

    if (kind === 'ingredients') {
      for (const row of rows) {
        const v = row.values;
        const supplier = v.supplierName
          ? refs.supplierByName.get(normalizeImportText(v.supplierName)) : undefined;
        const input = {
          name: v.name, category: v.category,
          supplier: supplier?.name ?? (v.supplierName || null),
          supplierId: supplier?.id ?? null,
          purchasePrice: v.purchasePrice, purchaseQuantity: v.purchaseQuantity,
          purchaseUnit: v.purchaseUnit, consumptionUnit: v.consumptionUnit,
          wastePct: v.wastePct || '0',
        };
        if (row.action === 'update' && row.existingId) {
          const before = await this.d.repo.getIngredient(row.existingId);
          const result = await this.d.kitchen.updateIngredient(row.existingId, input);
          if (!result.ok) throw new Error(`Fila ${row.row}: ${result.error}`);
          const after = await this.d.repo.getIngredient(row.existingId);
          updated++;
          await this.addItem(ctx, job, row.row, 'ingredient', row.existingId, 'update',
            before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
        } else {
          const result = await this.d.kitchen.createIngredient(input);
          if (!result.ok) throw new Error(`Fila ${row.row}: ${result.error}`);
          const after = await this.d.repo.getIngredient(result.value.id);
          created++;
          await this.addItem(ctx, job, row.row, 'ingredient', result.value.id, 'create',
            null, after as unknown as Record<string, unknown>);
        }
      }
      return { importedRows: rows.length, skippedRows: 0, summary: { created, updated } };
    }

    if (kind === 'products') {
      for (const row of rows) {
        const v = row.values;
        const recipe = v.recipeName
          ? refs.recipeByName.get(normalizeImportText(v.recipeName)) : undefined;
        const stamp = this.now().toISOString();
        if (row.action === 'update' && row.existingId) {
          const before = await this.d.store.getProduct(row.existingId);
          if (!before) throw new Error(`Fila ${row.row}: el producto ya no existe`);
          const after: ProductCatalogRecord = {
            ...before, name: v.name!, normalizedName: normalizeImportText(v.name!),
            category: v.category ?? '', sellingPriceGross: v.sellingPriceGross || null,
            vatRatePct: v.vatRatePct || null, recipeId: recipe?.id ?? null,
            active: v.active === '' ? before.active : v.active === 'sí',
            notes: v.notes ?? '', updatedAt: stamp,
          };
          await this.d.store.updateProduct(after);
          updated++;
          await this.addItem(ctx, job, row.row, 'product', after.id, 'update',
            before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
          if (recipe) await this.syncSalesMapping(ctx, job, row.row, after.name, recipe.id);
        } else {
          const product: ProductCatalogRecord = {
            id: this.newId(), tenantId: ctx.tenantId, name: v.name!,
            normalizedName: normalizeImportText(v.name!), category: v.category ?? '',
            sellingPriceGross: v.sellingPriceGross || null, vatRatePct: v.vatRatePct || null,
            recipeId: recipe?.id ?? null, active: v.active === '' ? true : v.active === 'sí',
            notes: v.notes ?? '', createdAt: stamp, updatedAt: stamp,
          };
          await this.d.store.createProduct(product);
          created++;
          await this.addItem(ctx, job, row.row, 'product', product.id, 'create',
            null, product as unknown as Record<string, unknown>);
          if (recipe) await this.syncSalesMapping(ctx, job, row.row, product.name, recipe.id);
        }
      }
      return { importedRows: rows.length, skippedRows: 0, summary: { created, updated } };
    }

    if (kind === 'recipes') {
      const groups = new Map<string, SmartImportRow[]>();
      for (const row of rows) {
        const key = row.groupKey ?? normalizeImportText(row.values.recipeName ?? '');
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      for (const group of groups.values()) {
        const first = group[0]!;
        const v = first.values;
        const lines = group.map((row) => {
          const ingredient = refs.ingredientByName.get(normalizeImportText(row.values.ingredientName ?? ''));
          if (!ingredient) throw new Error(`Fila ${row.row}: ingrediente no encontrado`);
          return { ingredientId: ingredient.id, quantity: row.values.quantity!, unit: row.values.unit! };
        });
        const input = {
          name: v.recipeName, description: v.description ?? '', category: v.category,
          servings: Number(v.servings), vatRatePct: v.vatRatePct,
          sellingPriceGross: v.sellingPriceGross || null,
          targetFoodCostPct: v.targetFoodCostPct || '30', lines,
        };
        if (first.action === 'update' && first.existingId) {
          const before = await this.d.repo.getRecipe(first.existingId);
          const result = await this.d.kitchen.updateRecipe(first.existingId, input);
          if (!result.ok) throw new Error(`Fila ${first.row}: ${result.error}`);
          const after = await this.d.repo.getRecipe(first.existingId);
          updated++;
          await this.addItem(ctx, job, first.row, 'recipe', first.existingId, 'update',
            before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
        } else {
          const result = await this.d.kitchen.createRecipe(input);
          if (!result.ok) throw new Error(`Fila ${first.row}: ${result.error}`);
          const after = await this.d.repo.getRecipe(result.value.id);
          created++;
          await this.addItem(ctx, job, first.row, 'recipe', result.value.id, 'create',
            null, after as unknown as Record<string, unknown>);
        }
      }
      return {
        importedRows: rows.length, skippedRows: 0,
        summary: { created, updated, recipes: groups.size },
      };
    }

    if (kind === 'purchase-prices') {
      for (const row of rows) {
        const v = row.values;
        const ingredient = refs.ingredientByName.get(normalizeImportText(v.ingredientName ?? ''));
        if (!ingredient) throw new Error(`Fila ${row.row}: ingrediente no encontrado`);
        const supplier = v.supplierName
          ? refs.supplierByName.get(normalizeImportText(v.supplierName)) : undefined;
        const stamp = v.effectiveDate ? `${v.effectiveDate}T12:00:00.000Z` : this.now().toISOString();
        const after: Ingredient = {
          ...ingredient,
          supplier: supplier?.name ?? (v.supplierName || ingredient.supplier),
          supplierId: supplier?.id ?? (v.supplierName ? null : ingredient.supplierId),
          purchasePrice: v.purchasePrice!, purchaseQuantity: v.purchaseQuantity!,
          purchaseUnit: v.purchaseUnit as UnitCode,
          consumptionUnit: (v.consumptionUnit || ingredient.consumptionUnit) as UnitCode,
          wastePct: v.wastePct || ingredient.wastePct,
          priceUpdatedAt: stamp, updatedAt: this.now().toISOString(), isDemo: false,
        };
        const validation = validateIngredientInput(after);
        if (!validation.ok) throw new Error(`Fila ${row.row}: ${Object.values(validation.errors).join('; ')}`);
        await this.d.repo.updateIngredient(after);
        const historyId = this.newId();
        await this.d.repo.addPriceHistory({
          id: historyId, ingredientId: ingredient.id,
          purchasePrice: after.purchasePrice, purchaseQuantity: after.purchaseQuantity,
          purchaseUnit: after.purchaseUnit, wastePct: after.wastePct,
          consumptionUnit: after.consumptionUnit, recordedAt: stamp,
          source: 'manual', purchaseId: null,
        });
        applied++;
        await this.addItem(ctx, job, row.row, 'ingredient-price', ingredient.id, 'price',
          ingredient as unknown as Record<string, unknown>,
          { ...after, priceHistoryId: historyId } as unknown as Record<string, unknown>);
      }
      return { importedRows: rows.length, skippedRows: 0, summary: { applied } };
    }

    if (kind === 'initial-stock') {
      for (const row of rows) {
        const v = row.values;
        const ingredient = refs.ingredientByName.get(normalizeImportText(v.ingredientName ?? ''));
        if (!ingredient) throw new Error(`Fila ${row.row}: ingrediente no encontrado`);
        const { location, error: locationError } = this.resolveImportLocation(refs.locations, v.locationName);
        if (locationError) throw new Error(`Fila ${row.row}: ${locationError}`);
        const locationId = location?.id ?? null;
        const unit = v.unit as UnitCode;
        const quantityBase = dec(v.quantity!).mul(UNITS[unit].toBase);
        // Existencias y mínimo DEL LOCAL de la fila (vacío = principal),
        // leídos ahora: varias filas del mismo ingrediente en locales
        // distintos no se pisan entre sí.
        const currentRow = await this.d.repo.getLocationStock(ingredient.id, locationId);
        const current = dec(currentRow?.stockBase ?? '0');
        const currentMin = dec(currentRow?.minStockBase ?? '0');
        const target = v.mode === 'add' ? current.add(quantityBase) : quantityBase;
        const delta = target.sub(current);
        const minUnit = (v.minStockUnit || unit) as UnitCode;
        const minBase = v.minStock
          ? dec(v.minStock).mul(UNITS[minUnit].toBase)
          : currentMin;
        const stamp = this.now().toISOString();
        let movementId: string | null = null;
        if (!delta.isZero()) {
          movementId = this.newId();
          const movement: InventoryMovement = {
            id: movementId, locationId, ingredientId: ingredient.id,
            type: v.mode === 'add' ? 'adjustment' : 'correction',
            quantityBase: delta.toString(),
            quantity: v.mode === 'add' ? v.quantity! : target.div(UNITS[unit].toBase).toString(),
            unit, stockBeforeBase: current.toString(), stockAfterBase: target.toString(),
            reason: v.reason || 'Stock inicial importado', purchaseId: null,
            idempotencyKey: `smart-import-${job.id}-${row.row}`,
            negativeAuthorized: false, negativeReason: null,
            actor: ctx.userId, createdAt: stamp,
          };
          await this.d.repo.addMovement(movement);
          await this.d.repo.setLocationStock(ingredient.id, locationId, target.toString(), stamp);
        }
        if (!minBase.eq(currentMin)) {
          await this.d.repo.setLocationMinStock(ingredient.id, locationId, minBase.toString(), stamp);
        }
        applied++;
        await this.addItem(ctx, job, row.row, 'ingredient-stock', ingredient.id, 'stock',
          {
            ingredientId: ingredient.id, locationId, stockBase: current.toString(),
            minStockBase: currentMin.toString(),
          },
          {
            ingredientId: ingredient.id, locationId, stockBase: target.toString(),
            minStockBase: minBase.toString(), movementId,
          });
      }
      return { importedRows: rows.length, skippedRows: 0, summary: { applied } };
    }

    // Ventas históricas: Brandium Sales importa y anti-duplica; aquí solo se
    // registra la trazabilidad para poder revertir.
    const mappingsBefore = new Map(
      (await this.d.salesStore.listMappings()).map((m) => [m.normalizedName, m]),
    );
    const explicitMappings: Array<{ externalName: string; recipeId: string }> = [];
    for (const row of rows) {
      if (!row.values.recipeName) continue;
      const recipe = refs.recipeByName.get(normalizeImportText(row.values.recipeName));
      if (recipe) explicitMappings.push({ externalName: row.values.productName!, recipeId: recipe.id });
    }
    const rawRows: RawRow[] = rows.map((row) => ({ row: row.row, values: row.values, include: true }));
    const result = await this.d.sales.importSales(ctx, {
      filename: job.filename || 'ventas-historicas.csv', format: 'csv',
      content: this.salesCsv(rawRows), mappings: explicitMappings,
    });
    if (!result.ok) throw new Error(result.error);
    for (const saleId of result.value.importedIds) {
      const sale = await this.d.salesStore.getSale(saleId, true);
      await this.addItem(ctx, job, null, 'sale', saleId, 'sale',
        null, sale as unknown as Record<string, unknown>);
    }
    const mappingsAfter = await this.d.salesStore.listMappings();
    for (const mapping of mappingsAfter) {
      const before = mappingsBefore.get(mapping.normalizedName);
      if (!before || before.recipeId !== mapping.recipeId || before.externalName !== mapping.externalName) {
        await this.addItem(ctx, job, null, 'sales-mapping', mapping.normalizedName, 'mapping',
          before ? before as unknown as Record<string, unknown> : null,
          mapping as unknown as Record<string, unknown>);
      }
    }
    return {
      importedRows: result.value.imported,
      skippedRows: result.value.duplicates + result.value.errors,
      summary: {
        imported: result.value.imported, duplicates: result.value.duplicates,
        errors: result.value.errors, pending: result.value.pending, linked: result.value.linked,
      },
    };
  }

  private async syncSalesMapping(
    ctx: TenantContext, job: ImportJobRecord, row: number, externalName: string, recipeId: string,
  ): Promise<void> {
    const normalizedName = normalizeProductName(externalName);
    const before = (await this.d.salesStore.listMappings())
      .find((m) => m.normalizedName === normalizedName) ?? null;
    if (before?.recipeId === recipeId && before.externalName === externalName) return;
    const stamp = this.now().toISOString();
    const after: SaleProductMapping = {
      id: before?.id ?? this.newId(), tenantId: ctx.tenantId, externalName,
      normalizedName, recipeId, createdAt: before?.createdAt ?? stamp, updatedAt: stamp,
    };
    await this.d.salesStore.upsertMapping(after);
    await this.addItem(ctx, job, row, 'sales-mapping', normalizedName, 'mapping',
      before ? before as unknown as Record<string, unknown> : null,
      after as unknown as Record<string, unknown>);
  }

  // ───── Reversión de una importación completada ─────

  private sameFields(
    current: Record<string, unknown> | null,
    expected: Record<string, unknown> | null,
    fields: string[],
  ): boolean {
    if (!current || !expected) return false;
    return fields.every((field) => JSON.stringify(current[field] ?? null) === JSON.stringify(expected[field] ?? null));
  }

  async revert(ctx: TenantContext, jobId: string): Promise<ServiceResult<{ job: ImportJobRecord }>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    const job = await this.d.store.getImportJob(jobId);
    if (!job) return fail(404, 'Importación no encontrada');
    if (job.status === 'reverted') return fail(409, 'Esta importación ya está revertida');
    if (job.status !== 'completed') return fail(409, 'Solo se puede revertir una importación completada');
    const items = await this.d.store.listImportJobItems(jobId);
    try {
      await this.d.repo.transaction(async () => {
        for (const item of [...items].reverse()) {
          await this.revertItem(ctx, job, item);
        }
        job.status = 'reverted';
        job.revertedAt = this.now().toISOString();
        job.revertedBy = ctx.userId;
        await this.d.store.updateImportJob(job);
      });
    } catch (err) {
      return fail(409, 'No se pudo revertir la importación sin pisar cambios posteriores', {
        items: [err instanceof Error ? err.message : 'Conflicto al revertir'],
      });
    }
    return ok({ job });
  }

  private async revertItem(
    ctx: TenantContext, job: ImportJobRecord, item: ImportJobItemRecord,
  ): Promise<void> {
    const stamp = this.now().toISOString();
    if (item.entityType === 'supplier') {
      const current = await this.d.repo.getSupplier(item.entityId);
      if (item.action === 'create') {
        if (!current) return;
        const deps = await this.d.repo.supplierDependencies(item.entityId);
        if (deps.ingredients > 0 || deps.purchases > 0 || deps.deposits > 0) {
          throw new Error(`El proveedor «${current.name}» ya se usa en ingredientes, compras o fianzas`);
        }
        await this.d.repo.deleteSupplier(item.entityId);
      } else if (item.before) {
        if (!current) throw new Error('El proveedor actualizado ya no existe');
        const before = item.before as unknown as Supplier;
        const result = await this.d.purchasing.updateSupplier(item.entityId, before);
        if (!result.ok) throw new Error(result.error);
      }
      return;
    }
    if (item.entityType === 'ingredient') {
      const current = await this.d.repo.getIngredient(item.entityId);
      if (item.action === 'create') {
        if (!current) return;
        const users = await this.d.repo.recipesUsingIngredient(item.entityId);
        const deps = await this.d.repo.ingredientDependencies(item.entityId);
        if (users.length > 0 || deps.purchaseLines > 0 || deps.movements > 0) {
          throw new Error(`El ingrediente «${current.name}» ya se usa en recetas, compras o movimientos`);
        }
        await this.d.repo.deleteIngredient(item.entityId);
      } else if (item.before) {
        if (!current) throw new Error('El ingrediente actualizado ya no existe');
        const before = item.before as unknown as Ingredient;
        const result = await this.d.kitchen.updateIngredient(item.entityId, before);
        if (!result.ok) throw new Error(result.error);
      }
      return;
    }
    if (item.entityType === 'recipe') {
      const current = await this.d.repo.getRecipe(item.entityId);
      if (item.action === 'create') {
        if (!current) return;
        const [products, mappings, sales] = await Promise.all([
          this.d.store.listProducts(), this.d.salesStore.listMappings(), this.d.salesStore.listSales(),
        ]);
        if (products.some((p) => p.recipeId === item.entityId)
          || mappings.some((m) => m.recipeId === item.entityId)
          || sales.some((s) => s.recipeId === item.entityId)) {
          throw new Error(`La receta «${current.name}» ya está vinculada a productos o ventas`);
        }
        await this.d.repo.deleteRecipe(item.entityId);
      } else if (item.before) {
        if (!current) throw new Error('La receta actualizada ya no existe');
        const before = item.before as unknown as Recipe;
        const result = await this.d.kitchen.updateRecipe(item.entityId, before);
        if (!result.ok) throw new Error(result.error);
      }
      return;
    }
    if (item.entityType === 'product') {
      if (item.action === 'create') {
        await this.d.store.deleteProduct(item.entityId);
      } else if (item.before) {
        const before = item.before as unknown as ProductCatalogRecord;
        if (!(await this.d.store.updateProduct({ ...before, updatedAt: stamp }))) {
          throw new Error('El producto actualizado ya no existe');
        }
      }
      return;
    }
    if (item.entityType === 'ingredient-price' && item.before && item.after) {
      const current = await this.d.repo.getIngredient(item.entityId);
      if (!current) throw new Error('El ingrediente del precio ya no existe');
      const fields = ['purchasePrice', 'purchaseQuantity', 'purchaseUnit', 'consumptionUnit', 'wastePct', 'supplierId'];
      if (!this.sameFields(current as unknown as Record<string, unknown>, item.after, fields)) {
        throw new Error(`El precio de «${current.name}» cambió después de la importación`);
      }
      const before = item.before as unknown as Ingredient;
      const restored: Ingredient = {
        ...current,
        supplier: before.supplier, supplierId: before.supplierId,
        purchasePrice: before.purchasePrice, purchaseQuantity: before.purchaseQuantity,
        purchaseUnit: before.purchaseUnit, consumptionUnit: before.consumptionUnit,
        wastePct: before.wastePct, priceUpdatedAt: stamp, updatedAt: stamp,
      };
      await this.d.repo.updateIngredient(restored);
      await this.d.repo.addPriceHistory({
        id: this.newId(), ingredientId: current.id,
        purchasePrice: restored.purchasePrice, purchaseQuantity: restored.purchaseQuantity,
        purchaseUnit: restored.purchaseUnit, wastePct: restored.wastePct,
        consumptionUnit: restored.consumptionUnit, recordedAt: stamp,
        source: 'manual', purchaseId: null,
      });
      return;
    }
    if (item.entityType === 'ingredient-stock' && item.before && item.after) {
      const current = await this.d.repo.getIngredient(item.entityId);
      if (!current) throw new Error('El ingrediente del stock ya no existe');
      // Local de la importación (importaciones antiguas sin locationId: principal).
      const locationId = typeof item.after.locationId === 'string' ? item.after.locationId : null;
      const currentRow = await this.d.repo.getLocationStock(current.id, locationId);
      const currentStock = dec(currentRow?.stockBase ?? '0');
      if (!currentStock.eq(String(item.after.stockBase))) {
        throw new Error(`El stock de «${current.name}» en ese local cambió después de la importación`);
      }
      const beforeStock = dec(String(item.before.stockBase));
      const delta = beforeStock.sub(currentStock);
      if (!delta.isZero()) {
        const baseUnit: UnitCode = UNITS[current.purchaseUnit].dimension === 'mass'
          ? 'g' : UNITS[current.purchaseUnit].dimension === 'volume' ? 'ml' : 'ud';
        await this.d.repo.addMovement({
          id: this.newId(), locationId, ingredientId: current.id, type: 'correction',
          quantityBase: delta.toString(),
          quantity: convert(beforeStock, baseUnit, current.purchaseUnit).toString(),
          unit: current.purchaseUnit,
          stockBeforeBase: currentStock.toString(), stockAfterBase: beforeStock.toString(),
          reason: `Reversión de importación ${job.id}`, purchaseId: null,
          idempotencyKey: `smart-import-revert-${job.id}-${item.id}`,
          negativeAuthorized: false, negativeReason: null, actor: ctx.userId, createdAt: stamp,
        });
        await this.d.repo.setLocationStock(current.id, locationId, beforeStock.toString(), stamp);
      }
      await this.d.repo.setLocationMinStock(
        current.id, locationId, String(item.before.minStockBase), stamp);
      return;
    }
    if (item.entityType === 'sale') {
      const current = await this.d.salesStore.getSale(item.entityId, true);
      if (!current || current.deletedAt) return;
      if (item.after && current.updatedAt !== String(item.after.updatedAt)) {
        throw new Error(`La venta importada «${current.productName}» se editó después`);
      }
      await this.d.salesStore.updateSale({ ...current, deletedAt: stamp, updatedAt: stamp });
      await this.d.salesStore.createHistory({
        id: this.newId(), tenantId: ctx.tenantId, saleId: current.id, action: 'delete',
        before: current, after: { ...current, deletedAt: stamp, updatedAt: stamp },
        userId: ctx.userId, createdAt: stamp,
      });
      return;
    }
    if (item.entityType === 'sales-mapping') {
      const current = (await this.d.salesStore.listMappings())
        .find((m) => m.normalizedName === item.entityId);
      if (item.after && current && current.recipeId !== String(item.after.recipeId)) {
        throw new Error(`La correspondencia «${current.externalName}» cambió después de la importación`);
      }
      if (!item.before) {
        await this.d.salesStore.deleteMapping(item.entityId);
      } else {
        const before = item.before as unknown as SaleProductMapping;
        await this.d.salesStore.upsertMapping({ ...before, updatedAt: stamp });
      }
    }
  }

  // ───── Facturas por foto / OCR (arquitectura preparada, sin simular) ─────

  async listInvoices(ctx: TenantContext): Promise<ServiceResult<{ invoices: InvoiceDraftRecord[]; ocr: ReturnType<typeof ocrStatus> }>> {
    if (!this.canRead(ctx)) return this.forbidden();
    return ok({
      invoices: await this.d.store.listInvoiceDrafts(100),
      ocr: ocrStatus(this.d.ocrProvider),
    });
  }

  async getInvoice(ctx: TenantContext, id: string): Promise<ServiceResult<{ invoice: InvoiceDraftRecord }>> {
    if (!this.canRead(ctx)) return this.forbidden();
    const invoice = await this.d.store.getInvoiceDraft(id);
    if (!invoice) return fail(404, 'Factura no encontrada');
    return ok({ invoice });
  }

  private invoiceMime(filename: string, declared: unknown, bytes: Uint8Array): string | null {
    const lower = filename.toLowerCase();
    const starts = (...values: number[]) => values.every((v, i) => bytes[i] === v);
    let detected: string | null = null;
    if (starts(0xff, 0xd8, 0xff)) detected = 'image/jpeg';
    else if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) detected = 'image/png';
    else if (bytes.length >= 12
      && new TextDecoder().decode(bytes.subarray(0, 4)) === 'RIFF'
      && new TextDecoder().decode(bytes.subarray(8, 12)) === 'WEBP') detected = 'image/webp';
    else if (new TextDecoder().decode(bytes.subarray(0, 4)) === '%PDF') detected = 'application/pdf';
    if (!detected) return null;
    const byExtension = lower.endsWith('.jpg') || lower.endsWith('.jpeg') ? 'image/jpeg'
      : lower.endsWith('.png') ? 'image/png'
        : lower.endsWith('.webp') ? 'image/webp'
          : lower.endsWith('.pdf') ? 'application/pdf' : null;
    if (byExtension && byExtension !== detected) return null;
    if (typeof declared === 'string' && declared && declared !== detected) return null;
    return detected;
  }

  async uploadInvoice(ctx: TenantContext, input: unknown): Promise<ServiceResult<{ invoice: InvoiceDraftRecord }>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    if (!isRecord(input) || typeof input.contentBase64 !== 'string' || !input.contentBase64) {
      return fail(400, 'Sube una foto o PDF de la factura');
    }
    const filename = safeFilename(input.filename);
    const bytes = decodeBase64(input.contentBase64);
    if (!bytes) return fail(400, 'El contenido del fichero no es válido (base64)');
    if (bytes.length === 0) return fail(400, 'El fichero está vacío');
    if (bytes.length > MAX_INVOICE_BYTES) {
      return fail(400, `La factura supera el límite de ${MAX_INVOICE_BYTES / (1024 * 1024)} MB`);
    }
    const mimeType = this.invoiceMime(filename, input.mimeType, bytes);
    if (!mimeType) {
      return fail(400, 'Formato no válido: sube una foto JPG, PNG o WebP, o un PDF de la factura');
    }
    const stamp = this.now().toISOString();
    const draft: InvoiceDraftRecord = {
      id: this.newId(), tenantId: ctx.tenantId,
      status: this.d.ocrProvider ? 'extracted' : 'ocr_not_configured',
      ocrProvider: this.d.ocrProvider?.name ?? null,
      filename, mimeType, sizeBytes: bytes.length, fileSha256: sha256(bytes),
      extraction: null, reviewed: null, errorMessage: null,
      createdBy: ctx.userId, createdAt: stamp, updatedAt: stamp, confirmedAt: null,
    };
    if (this.d.ocrProvider) {
      try {
        const extracted = await this.d.ocrProvider.extract({ filename, mimeType, bytes });
        draft.extraction = await this.sanitizeExtraction(extracted);
      } catch (err) {
        draft.status = 'failed';
        draft.errorMessage = `El proveedor OCR no pudo leer la factura: ${err instanceof Error ? err.message.slice(0, 200) : 'error desconocido'}`;
      }
    }
    await this.d.store.createInvoiceDraft(draft);
    return ok({ invoice: draft });
  }

  private cleanText(raw: unknown, max: number): string | null {
    if (typeof raw !== 'string') return null;
    const value = raw.trim().slice(0, max);
    return value || null;
  }

  private cleanDecimal(raw: unknown): string | null {
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    const parsed = parseImportNumber(String(raw));
    return parsed !== null && !dec(parsed).isNegative() ? parsed : null;
  }

  private async sanitizeExtraction(raw: unknown): Promise<InvoiceExtraction> {
    if (!isRecord(raw)) throw new Error('Extracción OCR no válida');
    const refs = await this.references();
    const rawLines = Array.isArray(raw.lines) ? raw.lines.slice(0, MAX_INVOICE_LINES) : [];
    const lines: InvoiceExtractionLine[] = rawLines.map((item) => {
      const line = isRecord(item) ? item : {};
      const description = this.cleanText(line.description, 240) ?? '';
      const ingredientId = isUuid(line.ingredientId)
        && refs.ingredients.some((i) => i.id === line.ingredientId) ? line.ingredientId : null;
      const byName = ingredientId
        ? refs.ingredients.find((i) => i.id === ingredientId)
        : refs.ingredientByName.get(normalizeImportText(description));
      const unitRaw = typeof line.unit === 'string' ? parseUnit(line.unit) : null;
      return {
        description,
        quantity: this.cleanDecimal(line.quantity),
        unit: unitRaw,
        unitPriceNet: this.cleanDecimal(line.unitPriceNet),
        vatRatePct: this.cleanDecimal(line.vatRatePct),
        lineTotalNet: this.cleanDecimal(line.lineTotalNet),
        ingredientId: byName?.id ?? null,
        ingredientName: byName?.name ?? null,
      };
    }).filter((line) => line.description !== '');
    const dateRaw = typeof raw.invoiceDate === 'string' ? parseImportDate(raw.invoiceDate) : null;
    return {
      supplierName: this.cleanText(raw.supplierName, 160),
      supplierTaxId: this.cleanText(raw.supplierTaxId, 40)?.replace(/[\s-]/g, '').toUpperCase() ?? null,
      invoiceDate: dateRaw,
      documentNumber: this.cleanText(raw.documentNumber, 80),
      currency: this.cleanText(raw.currency, 3)?.toUpperCase() ?? null,
      subtotalNet: this.cleanDecimal(raw.subtotalNet),
      taxTotal: this.cleanDecimal(raw.taxTotal),
      totalGross: this.cleanDecimal(raw.totalGross),
      lines,
      warnings: Array.isArray(raw.warnings)
        ? raw.warnings.filter((w): w is string => typeof w === 'string').slice(0, 20).map((w) => w.slice(0, 300))
        : [],
    };
  }

  async reviewInvoice(
    ctx: TenantContext, id: string, input: unknown,
  ): Promise<ServiceResult<{ invoice: InvoiceDraftRecord }>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    const draft = await this.d.store.getInvoiceDraft(id);
    if (!draft) return fail(404, 'Factura no encontrada');
    if (!this.d.ocrProvider || draft.status === 'ocr_not_configured') {
      return fail(409, 'OCR no configurado: no hay datos extraídos que revisar');
    }
    if (draft.status === 'confirmed') return fail(409, 'La factura ya está confirmada');
    if (!isRecord(input)) return fail(400, 'Datos de revisión no válidos');
    try {
      draft.reviewed = await this.sanitizeExtraction(input.reviewed ?? input);
    } catch (err) {
      return fail(400, err instanceof Error ? err.message : 'Datos de revisión no válidos');
    }
    draft.status = 'reviewed';
    draft.updatedAt = this.now().toISOString();
    await this.d.store.updateInvoiceDraft(draft);
    return ok({ invoice: draft });
  }

  async confirmInvoice(
    ctx: TenantContext, id: string, input: unknown,
  ): Promise<ServiceResult<{ invoice: InvoiceDraftRecord; job: ImportJobRecord }>> {
    if (!this.canWrite(ctx)) return this.forbidden();
    const draft = await this.d.store.getInvoiceDraft(id);
    if (!draft) return fail(404, 'Factura no encontrada');
    if (!this.d.ocrProvider || draft.status === 'ocr_not_configured') {
      return fail(409, 'OCR no configurado: no se puede confirmar una extracción que no existe');
    }
    if (draft.status === 'confirmed') return fail(409, 'La factura ya está confirmada');
    if (draft.status !== 'reviewed' || !draft.reviewed) {
      return fail(409, 'Revisa primero los datos extraídos y guarda la revisión');
    }
    const applyPrices = isRecord(input) && input.applyPrices === true;
    const createSupplier = isRecord(input) && input.createSupplier === true;
    const reviewed = draft.reviewed;
    const job = this.jobBase(ctx, 'purchase-prices', draft.filename, 'manual', draft.fileSha256);
    job.totalRows = reviewed.lines.length;
    try {
      await this.d.repo.transaction(async () => {
        job.status = 'completed';
        job.completedAt = this.now().toISOString();
        await this.d.store.createImportJob(job);
        const refs = await this.references();
        let supplier: Supplier | undefined;
        if (reviewed.supplierName) {
          supplier = refs.supplierByName.get(normalizeImportText(reviewed.supplierName))
            ?? refs.suppliers.find((s) => reviewed.supplierTaxId && s.taxId === reviewed.supplierTaxId);
          if (!supplier && createSupplier) {
            const result = await this.d.purchasing.createSupplier({
              name: reviewed.supplierName, taxId: reviewed.supplierTaxId,
              contactName: null, phone: null, email: null, address: null,
              notes: 'Creado al confirmar una factura revisada', active: true,
            });
            if (!result.ok) throw new Error(result.error);
            supplier = result.value;
            await this.addItem(ctx, job, null, 'supplier', supplier.id, 'create',
              null, supplier as unknown as Record<string, unknown>);
          }
        }
        let applied = 0;
        if (applyPrices) {
          for (const [index, line] of reviewed.lines.entries()) {
            if (!line.ingredientId || !line.quantity || !line.unit || !line.unitPriceNet) continue;
            const ingredient = await this.d.repo.getIngredient(line.ingredientId);
            if (!ingredient) throw new Error(`Línea ${index + 1}: el ingrediente vinculado ya no existe`);
            const unit = line.unit as UnitCode;
            if (!areCompatible(unit, ingredient.purchaseUnit)
              || !areCompatible(unit, ingredient.consumptionUnit)) {
              throw new Error(`Línea ${index + 1}: unidad incompatible con «${ingredient.name}»; no se convierte peso↔volumen sin densidad`);
            }
            const stamp = this.now().toISOString();
            const after: Ingredient = {
              ...ingredient,
              supplier: supplier?.name ?? ingredient.supplier,
              supplierId: supplier?.id ?? ingredient.supplierId,
              purchasePrice: dec(line.unitPriceNet).mul(line.quantity).toString(),
              purchaseQuantity: line.quantity,
              purchaseUnit: unit,
              priceUpdatedAt: stamp, updatedAt: stamp, isDemo: false,
            };
            await this.d.repo.updateIngredient(after);
            const historyId = this.newId();
            await this.d.repo.addPriceHistory({
              id: historyId, ingredientId: ingredient.id,
              purchasePrice: after.purchasePrice, purchaseQuantity: after.purchaseQuantity,
              purchaseUnit: after.purchaseUnit, wastePct: after.wastePct,
              consumptionUnit: after.consumptionUnit, recordedAt: stamp,
              source: 'manual', purchaseId: null,
            });
            applied++;
            await this.addItem(ctx, job, index + 1, 'ingredient-price', ingredient.id, 'price',
              ingredient as unknown as Record<string, unknown>,
              { ...after, priceHistoryId: historyId } as unknown as Record<string, unknown>);
          }
        }
        job.importedRows = applied;
        job.skippedRows = reviewed.lines.length - applied;
        job.summary = {
          invoiceDraftId: draft.id, applyPrices, appliedPrices: applied,
          supplierId: supplier?.id ?? null, supplierName: reviewed.supplierName,
          documentNumber: reviewed.documentNumber, invoiceDate: reviewed.invoiceDate,
        };
        await this.d.store.updateImportJob(job);
        draft.status = 'confirmed';
        draft.confirmedAt = this.now().toISOString();
        draft.updatedAt = draft.confirmedAt;
        await this.d.store.updateInvoiceDraft(draft);
      });
    } catch (err) {
      const failed = {
        ...job, status: 'failed' as const, completedAt: null, importedRows: 0,
        errorMessage: 'La confirmación de la factura falló y no se aplicó ningún precio',
        summary: { invoiceDraftId: draft.id, cause: err instanceof Error ? err.message.slice(0, 300) : 'Error desconocido' },
      };
      await this.recordFailedJob(failed);
      return fail(409, failed.errorMessage, { items: [failed.summary.cause as string] });
    }
    return ok({ invoice: draft, job });
  }
}
