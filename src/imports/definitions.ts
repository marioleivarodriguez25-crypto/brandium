/**
 * Definiciones de Importación Inteligente: tipos importables, campos de
 * Brandium, alias de cabecera y filas de ejemplo para las plantillas.
 *
 * La misma definición alimenta detección de columnas, vista previa editable,
 * validación en servidor y plantillas CSV/XLSX. Añadir un tipo nuevo no debe
 * requerir tocar la UI: la página se construye desde la API.
 */

export const SMART_IMPORT_KINDS = [
  'ingredients',
  'recipes',
  'products',
  'suppliers',
  'purchase-prices',
  'initial-stock',
  'sales',
] as const;
export type SmartImportKind = (typeof SMART_IMPORT_KINDS)[number];

export const isSmartImportKind = (v: unknown): v is SmartImportKind =>
  typeof v === 'string' && (SMART_IMPORT_KINDS as readonly string[]).includes(v);

export type ImportFieldType = 'text' | 'decimal' | 'integer' | 'unit' | 'date' | 'boolean' | 'select';

export interface ImportFieldDefinition {
  key: string;
  label: string;
  /** Cabecera de la plantilla descargable. */
  header: string;
  required: boolean;
  type: ImportFieldType;
  aliases: string[];
  help?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface SmartImportDefinition {
  kind: SmartImportKind;
  label: string;
  description: string;
  /** Orden recomendado dentro del asistente inicial. */
  setupOrder: number;
  fields: ImportFieldDefinition[];
  example: Record<string, string>;
  notes: string[];
}

const unitOptions = [
  { value: 'kg', label: 'kg — kilogramos' },
  { value: 'g', label: 'g — gramos' },
  { value: 'l', label: 'l — litros' },
  { value: 'ml', label: 'ml — mililitros' },
  { value: 'ud', label: 'ud — unidades' },
  { value: 'docena', label: 'docena — 12 unidades' },
];

const f = (
  key: string,
  label: string,
  header: string,
  required: boolean,
  type: ImportFieldType,
  aliases: string[],
  help?: string,
  options?: ImportFieldDefinition['options'],
): ImportFieldDefinition => ({ key, label, header, required, type, aliases, ...(help ? { help } : {}), ...(options ? { options } : {}) });

export const SMART_IMPORT_DEFINITIONS: Record<SmartImportKind, SmartImportDefinition> = {
  suppliers: {
    kind: 'suppliers',
    label: 'Proveedores',
    description: 'Empresas y personas a las que compras, con contacto y CIF/NIF si lo tienes.',
    setupOrder: 2,
    fields: [
      f('name', 'Nombre comercial', 'proveedor', true, 'text', ['proveedor', 'nombre', 'empresa', 'razon social', 'supplier']),
      f('taxId', 'CIF/NIF', 'cif_nif', false, 'text', ['cif', 'nif', 'cif nif', 'tax id', 'identificacion fiscal']),
      f('contactName', 'Persona de contacto', 'contacto', false, 'text', ['contacto', 'persona de contacto', 'contact']),
      f('phone', 'Teléfono', 'telefono', false, 'text', ['telefono', 'movil', 'phone']),
      f('email', 'Correo', 'correo', false, 'text', ['correo', 'email', 'e mail', 'mail']),
      f('address', 'Dirección', 'direccion', false, 'text', ['direccion', 'domicilio', 'address']),
      f('notes', 'Observaciones', 'observaciones', false, 'text', ['observaciones', 'notas', 'notes']),
      f('active', 'Activo', 'activo', false, 'boolean', ['activo', 'active', 'estado'], 'Sí/no. Vacío = sí.'),
    ],
    example: {
      name: 'Frutas Pepe', taxId: 'B12345678', contactName: 'Pepe Ruiz', phone: '600 000 001',
      email: 'pedidos@frutaspepe.example', address: 'Calle Mayor 1', notes: 'Reparto lunes y jueves', active: 'sí',
    },
    notes: ['Si el proveedor ya existe, la fila se marca duplicada: puedes omitirla o actualizar sus datos.'],
  },
  ingredients: {
    kind: 'ingredients',
    label: 'Ingredientes',
    description: 'Materias primas con precio de compra sin IVA, cantidad comprada, unidades y merma.',
    setupOrder: 3,
    fields: [
      f('name', 'Ingrediente', 'ingrediente', true, 'text', ['ingrediente', 'producto', 'nombre', 'articulo', 'ingredient']),
      f('category', 'Categoría', 'categoria', true, 'text', ['categoria', 'familia', 'grupo', 'category']),
      f('supplierName', 'Proveedor habitual', 'proveedor', false, 'text', ['proveedor', 'proveedor habitual', 'supplier'], 'Debe existir en Proveedores para enlazarlo; si no, queda como texto.'),
      f('purchasePrice', 'Precio de compra sin IVA (€)', 'precio_compra_sin_iva', true, 'decimal', ['precio compra sin iva', 'precio de compra', 'precio compra', 'precio', 'coste', 'purchase price'], 'Precio pagado por la cantidad comprada, sin IVA.'),
      f('purchaseQuantity', 'Cantidad comprada', 'cantidad_compra', true, 'decimal', ['cantidad compra', 'cantidad comprada', 'cantidad', 'purchase quantity']),
      f('purchaseUnit', 'Unidad de compra', 'unidad_compra', true, 'unit', ['unidad compra', 'unidad de compra', 'unidad', 'purchase unit'], 'kg, g, l, ml, ud o docena.', unitOptions),
      f('consumptionUnit', 'Unidad de consumo', 'unidad_consumo', true, 'unit', ['unidad consumo', 'unidad de consumo', 'consumption unit'], 'Mismo tipo que la de compra: peso con peso, volumen con volumen.', unitOptions),
      f('wastePct', 'Merma %', 'merma_pct', false, 'decimal', ['merma pct', 'merma', 'desperdicio pct', 'waste']),
    ],
    example: {
      name: 'Tomate', category: 'Verdura', supplierName: 'Frutas Pepe', purchasePrice: '2,40',
      purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '10',
    },
    notes: [
      'Conversiones automáticas solo dentro del mismo tipo: kg↔g, litros↔ml y docenas↔unidades.',
      'Nunca se convierte peso a volumen (o al revés) sin una densidad válida.',
      'Si el ingrediente ya existe, puedes omitir la fila o actualizar precio y datos.',
    ],
  },
  recipes: {
    kind: 'recipes',
    label: 'Recetas / escandallos',
    description: 'Una fila por ingrediente de cada plato. Las filas con el mismo plato forman una receta.',
    setupOrder: 4,
    fields: [
      f('recipeName', 'Plato / receta', 'plato', true, 'text', ['plato', 'receta', 'nombre plato', 'recipe']),
      f('category', 'Categoría', 'categoria', true, 'text', ['categoria', 'familia', 'category']),
      f('servings', 'Raciones', 'raciones', true, 'integer', ['raciones', 'porciones', 'servings']),
      f('vatRatePct', 'IVA %', 'iva_pct', true, 'decimal', ['iva pct', 'iva', 'vat']),
      f('sellingPriceGross', 'Precio de venta con IVA (€)', 'precio_venta_con_iva', false, 'decimal', ['precio venta con iva', 'precio venta', 'pvp', 'precio']),
      f('description', 'Descripción', 'descripcion', false, 'text', ['descripcion', 'description']),
      f('targetFoodCostPct', 'Food Cost objetivo %', 'food_cost_objetivo_pct', false, 'decimal', ['food cost objetivo pct', 'food cost objetivo', 'objetivo food cost']),
      f('ingredientName', 'Ingrediente', 'ingrediente', true, 'text', ['ingrediente', 'ingredient']),
      f('quantity', 'Cantidad por receta', 'cantidad', true, 'decimal', ['cantidad', 'cantidad ingrediente', 'quantity']),
      f('unit', 'Unidad', 'unidad', true, 'unit', ['unidad', 'unit'], 'Debe ser compatible con el ingrediente.', unitOptions),
    ],
    example: {
      recipeName: 'Ensalada de tomate', category: 'Entrantes', servings: '1', vatRatePct: '10',
      sellingPriceGross: '8,50', description: '', targetFoodCostPct: '30',
      ingredientName: 'Tomate', quantity: '180', unit: 'g',
    },
    notes: [
      'Repite el nombre del plato en cada fila de ingrediente; la cabecera debe coincidir en todas sus filas.',
      'Los ingredientes deben existir antes (impórtalos en el paso anterior).',
      'Una receta sin ingredientes válidos o con datos contradictorios se marca incompleta y no se importa.',
    ],
  },
  products: {
    kind: 'products',
    label: 'Productos de carta / TPV',
    description: 'Catálogo vendible: nombre tal como aparece en carta o TPV, precio, IVA y receta vinculada.',
    setupOrder: 5,
    fields: [
      f('name', 'Producto', 'producto', true, 'text', ['producto', 'nombre', 'articulo', 'product']),
      f('category', 'Categoría', 'categoria', false, 'text', ['categoria', 'familia', 'category']),
      f('sellingPriceGross', 'Precio de venta con IVA (€)', 'precio_venta_con_iva', false, 'decimal', ['precio venta con iva', 'precio venta', 'pvp', 'precio']),
      f('vatRatePct', 'IVA %', 'iva_pct', false, 'decimal', ['iva pct', 'iva', 'vat']),
      f('recipeName', 'Receta vinculada', 'receta', false, 'text', ['receta', 'plato', 'recipe'], 'Si existe, también se guarda la correspondencia TPV→receta para ventas.'),
      f('active', 'Activo', 'activo', false, 'boolean', ['activo', 'active', 'estado']),
      f('notes', 'Observaciones', 'observaciones', false, 'text', ['observaciones', 'notas', 'notes']),
    ],
    example: {
      name: 'ENSALADA TOMATE', category: 'Entrantes', sellingPriceGross: '8,50', vatRatePct: '10',
      recipeName: 'Ensalada de tomate', active: 'sí', notes: '',
    },
    notes: ['El producto no sustituye a la receta: es el nombre vendible/TPV y puede apuntar a su escandallo.'],
  },
  'purchase-prices': {
    kind: 'purchase-prices',
    label: 'Precios de compra',
    description: 'Actualiza el precio vigente de ingredientes existentes y deja histórico. Nada cambia sin confirmar.',
    setupOrder: 6,
    fields: [
      f('ingredientName', 'Ingrediente', 'ingrediente', true, 'text', ['ingrediente', 'producto', 'nombre', 'ingredient']),
      f('supplierName', 'Proveedor', 'proveedor', false, 'text', ['proveedor', 'supplier']),
      f('purchasePrice', 'Precio de compra sin IVA (€)', 'precio_compra_sin_iva', true, 'decimal', ['precio compra sin iva', 'precio de compra', 'precio compra', 'precio', 'coste']),
      f('purchaseQuantity', 'Cantidad comprada', 'cantidad_compra', true, 'decimal', ['cantidad compra', 'cantidad comprada', 'cantidad']),
      f('purchaseUnit', 'Unidad de compra', 'unidad_compra', true, 'unit', ['unidad compra', 'unidad de compra', 'unidad'], undefined, unitOptions),
      f('consumptionUnit', 'Unidad de consumo', 'unidad_consumo', false, 'unit', ['unidad consumo', 'unidad de consumo'], 'Vacío = conservar la actual.', unitOptions),
      f('wastePct', 'Merma %', 'merma_pct', false, 'decimal', ['merma pct', 'merma']),
      f('effectiveDate', 'Fecha del precio', 'fecha', false, 'date', ['fecha', 'fecha precio', 'date']),
    ],
    example: {
      ingredientName: 'Tomate', supplierName: 'Frutas Pepe', purchasePrice: '2,64', purchaseQuantity: '1',
      purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '10', effectiveDate: '',
    },
    notes: ['El precio se interpreta por la cantidad y unidad indicadas; no se inventa una conversión peso↔volumen.'],
  },
  'initial-stock': {
    kind: 'initial-stock',
    label: 'Stock inicial',
    description: 'Existencias de partida por ingrediente y local (vacío = principal), con mínimo por local opcional y movimiento trazable.',
    setupOrder: 7,
    fields: [
      f('ingredientName', 'Ingrediente', 'ingrediente', true, 'text', ['ingrediente', 'producto', 'nombre', 'ingredient']),
      f('quantity', 'Cantidad', 'cantidad', true, 'decimal', ['cantidad', 'stock', 'existencias', 'quantity']),
      f('unit', 'Unidad', 'unidad', true, 'unit', ['unidad', 'unit'], undefined, unitOptions),
      f('mode', 'Modo', 'modo', false, 'select', ['modo', 'accion', 'mode'], 'Fijar = dejar el stock en esa cantidad. Sumar = añadir a lo existente.', [
        { value: 'set', label: 'Fijar stock inicial' },
        { value: 'add', label: 'Sumar al stock actual' },
      ]),
      f('minStock', 'Stock mínimo', 'stock_minimo', false, 'decimal', ['stock minimo', 'minimo', 'min stock']),
      f('minStockUnit', 'Unidad del mínimo', 'unidad_stock_minimo', false, 'unit', ['unidad stock minimo', 'unidad minimo'], 'Vacío = misma unidad que la cantidad.', unitOptions),
      f('locationName', 'Local', 'local', false, 'text', ['local', 'location', 'almacen', 'establecimiento'], 'Vacío = local principal. El stock y el mínimo son de ese local.'),
      f('reason', 'Motivo', 'motivo', false, 'text', ['motivo', 'observaciones', 'notas', 'reason']),
    ],
    example: {
      ingredientName: 'Tomate', quantity: '12', unit: 'kg', mode: 'set',
      minStock: '3', minStockUnit: 'kg', locationName: '', reason: 'Inventario inicial',
    },
    notes: [
      'Cada ajuste genera un movimiento de inventario en su local; revertir la importación genera el movimiento contrario en el mismo local.',
      'Sin columna «local», el stock inicial va al local principal. El mismo ingrediente puede venir en varias filas, una por local.',
    ],
  },
  sales: {
    kind: 'sales',
    label: 'Ventas históricas',
    description: 'Ventas y devoluciones pasadas del TPV. Reutiliza Brandium Sales, sus anti-duplicados y coste histórico.',
    setupOrder: 8,
    fields: [
      f('date', 'Fecha', 'fecha', true, 'date', ['fecha', 'date', 'dia']),
      f('productName', 'Producto', 'producto', true, 'text', ['producto', 'product', 'nombre', 'articulo', 'concepto']),
      f('quantity', 'Unidades', 'unidades', true, 'decimal', ['unidades', 'cantidad', 'quantity', 'uds', 'qty']),
      f('unitPriceGross', 'Precio unitario con IVA (€)', 'precio', true, 'decimal', ['precio', 'precio unitario', 'precio bruto', 'unit price', 'price', 'pvp']),
      f('vatRatePct', 'IVA %', 'iva_pct', false, 'decimal', ['iva pct', 'iva', 'vat', 'tipo iva']),
      f('discountPct', 'Descuento %', 'descuento_pct', false, 'decimal', ['descuento pct', 'descuento', 'discount', 'dto', 'dto pct']),
      f('kind', 'Tipo', 'tipo', false, 'select', ['tipo', 'kind', 'operacion'], undefined, [
        { value: 'sale', label: 'Venta' },
        { value: 'return', label: 'Devolución' },
      ]),
      f('externalId', 'Id externo / ticket', 'id_externo', false, 'text', ['id externo', 'external id', 'id', 'referencia', 'ticket']),
      f('recipeName', 'Receta', 'receta', false, 'text', ['receta', 'recipe', 'plato']),
    ],
    example: {
      date: '2026-12-01', productName: 'ENSALADA TOMATE', quantity: '12', unitPriceGross: '8,50',
      vatRatePct: '10', discountPct: '0', kind: 'sale', externalId: 'TPV-1001', recipeName: 'Ensalada de tomate',
    },
    notes: [
      'Anti-duplicados de Brandium Sales: id externo o huella exacta fecha+producto+unidades+precio+tipo+descuento.',
      'Sin receta vinculada la venta cuenta en facturación, pero no en coste ni margen.',
    ],
  },
};

export const SMART_IMPORT_KIND_LIST = SMART_IMPORT_KINDS.map((kind) => SMART_IMPORT_DEFINITIONS[kind]);

/** Normalización para cabeceras y nombres: sin acentos, minúsculas y separadores como espacios. */
export function normalizeImportText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
