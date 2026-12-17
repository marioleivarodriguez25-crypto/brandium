import type { InvoiceExtraction } from './store.ts';

/**
 * Puerto OCR de facturas.
 *
 * Brandium NO incluye hoy un proveedor OCR conectado: sin proveedor inyectado
 * el estado es «OCR no configurado» y no se extrae ni se simula ningún dato.
 * Cuando se contrate/configure un proveedor real (con sus credenciales por
 * entorno y revisión de privacidad), se implementa esta interfaz y el resto
 * del flujo —revisión humana, vinculación con ingredientes y confirmación
 * expresa antes de tocar precios— ya está preparado.
 */
export interface InvoiceOcrProvider {
  /** Nombre estable del proveedor, para trazabilidad. Nunca una clave. */
  readonly name: string;
  extract(input: {
    filename: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<InvoiceExtraction>;
}

export interface OcrStatus {
  configured: boolean;
  provider: string | null;
  message: string;
}

export function ocrStatus(provider: InvoiceOcrProvider | undefined): OcrStatus {
  return provider
    ? {
        configured: true,
        provider: provider.name,
        message: 'Proveedor OCR configurado. Revisa siempre los datos extraídos antes de confirmar.',
      }
    : {
        configured: false,
        provider: null,
        message: 'OCR no configurado: puedes registrar la factura, pero Brandium no extraerá datos de la foto hasta conectar un proveedor OCR real.',
      };
}
