import type { SmartImportKind } from './definitions.ts';

/**
 * Persistencia de Importación Inteligente.
 *
 * Implementaciones: PostgreSQL (migración 0009, RLS + FORCE), SQLite v11
 * (aislamiento por tenant_id en consultas) y memoria para la demo. Ningún
 * método acepta un tenant del cliente: siempre manda el contexto validado.
 *
 * - import_jobs / import_job_items: trazabilidad y reversión. Cada entidad
 *   creada/actualizada guarda antes/después para poder deshacer con control.
 * - product_catalog: productos vendibles de carta/TPV, vinculados opcionalmente
 *   a una receta y sincronizados con las correspondencias de Brandium Sales.
 * - import_column_mappings: correspondencias columna del usuario → campo
 *   Brandium recordadas por empresa y tipo.
 * - invoice_drafts: borradores de factura. La imagen NO se persiste; solo
 *   metadatos, huella y, si un proveedor OCR real está configurado, la
 *   extracción estructurada pendiente de revisión humana.
 */

export type ImportJobStatus = 'completed' | 'failed' | 'reverted';
export type ImportItemAction = 'create' | 'update' | 'stock' | 'price' | 'sale' | 'mapping';

export interface ImportJobRecord {
  id: string;
  tenantId: string;
  kind: SmartImportKind;
  status: ImportJobStatus;
  filename: string;
  format: 'csv' | 'xlsx' | 'manual';
  /** SHA-256 del fichero confirmado; null si se confirmó desde filas editadas sin fichero. */
  fileSha256: string | null;
  totalRows: number;
  importedRows: number;
  skippedRows: number;
  errorRows: number;
  duplicateRows: number;
  warningCount: number;
  summary: Record<string, unknown>;
  errorMessage: string | null;
  createdBy: string | null;
  createdAt: string;
  completedAt: string | null;
  revertedAt: string | null;
  revertedBy: string | null;
}

export interface ImportJobItemRecord {
  id: string;
  tenantId: string;
  jobId: string;
  rowNumber: number | null;
  entityType: string;
  entityId: string;
  action: ImportItemAction;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  createdAt: string;
}

export interface ProductCatalogRecord {
  id: string;
  tenantId: string;
  name: string;
  normalizedName: string;
  category: string;
  sellingPriceGross: string | null;
  vatRatePct: string | null;
  recipeId: string | null;
  active: boolean;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface ImportColumnMappingRecord {
  id: string;
  tenantId: string;
  kind: SmartImportKind;
  header: string;
  normalizedHeader: string;
  fieldKey: string;
  createdAt: string;
  updatedAt: string;
}

export type InvoiceDraftStatus = 'ocr_not_configured' | 'extracted' | 'reviewed' | 'confirmed' | 'failed';

export interface InvoiceExtractionLine {
  description: string;
  quantity: string | null;
  unit: string | null;
  unitPriceNet: string | null;
  vatRatePct: string | null;
  lineTotalNet: string | null;
  ingredientId: string | null;
  ingredientName: string | null;
}

export interface InvoiceExtraction {
  supplierName: string | null;
  supplierTaxId: string | null;
  invoiceDate: string | null;
  documentNumber: string | null;
  currency: string | null;
  subtotalNet: string | null;
  taxTotal: string | null;
  totalGross: string | null;
  lines: InvoiceExtractionLine[];
  warnings: string[];
}

export interface InvoiceDraftRecord {
  id: string;
  tenantId: string;
  status: InvoiceDraftStatus;
  ocrProvider: string | null;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  fileSha256: string;
  extraction: InvoiceExtraction | null;
  reviewed: InvoiceExtraction | null;
  errorMessage: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  confirmedAt: string | null;
}

export interface SmartImportStore {
  createImportJob(job: ImportJobRecord): Promise<void>;
  updateImportJob(job: ImportJobRecord): Promise<boolean>;
  getImportJob(id: string): Promise<ImportJobRecord | null>;
  listImportJobs(limit?: number): Promise<ImportJobRecord[]>;
  createImportJobItem(item: ImportJobItemRecord): Promise<void>;
  listImportJobItems(jobId: string): Promise<ImportJobItemRecord[]>;

  listProducts(): Promise<ProductCatalogRecord[]>;
  getProduct(id: string): Promise<ProductCatalogRecord | null>;
  createProduct(product: ProductCatalogRecord): Promise<void>;
  updateProduct(product: ProductCatalogRecord): Promise<boolean>;
  deleteProduct(id: string): Promise<boolean>;

  listColumnMappings(kind: SmartImportKind): Promise<ImportColumnMappingRecord[]>;
  upsertColumnMapping(mapping: ImportColumnMappingRecord): Promise<void>;

  createInvoiceDraft(draft: InvoiceDraftRecord): Promise<void>;
  updateInvoiceDraft(draft: InvoiceDraftRecord): Promise<boolean>;
  getInvoiceDraft(id: string): Promise<InvoiceDraftRecord | null>;
  listInvoiceDrafts(limit?: number): Promise<InvoiceDraftRecord[]>;
}
