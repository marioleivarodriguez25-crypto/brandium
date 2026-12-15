import type { Ingredient, Recipe } from '../shared/types.ts';
import type { UnitCode } from '../shared/engine/units.ts';

/**
 * Datos de DEMOSTRACIÓN. Todos los registros se guardan con isDemo = true y la interfaz los
 * etiqueta como "Demo". Los precios son ilustrativos: NO son precios de mercado ni de ningún proveedor.
 * Se pueden borrar de una vez desde la aplicación.
 */

interface DemoIngredient {
  key: string;
  name: string;
  category: string;
  price: string;
  qty: string;
  unit: UnitCode;
  consume: UnitCode;
  waste: string;
}

const DEMO_INGREDIENTS: DemoIngredient[] = [
  { key: 'patata', name: 'Patata', category: 'Verdura', price: '8.00', qty: '10', unit: 'kg', consume: 'g', waste: '15' },
  { key: 'huevo', name: 'Huevos M', category: 'Huevos y lácteos', price: '2.60', qty: '1', unit: 'docena', consume: 'ud', waste: '0' },
  { key: 'cebolla', name: 'Cebolla', category: 'Verdura', price: '12.00', qty: '10', unit: 'kg', consume: 'g', waste: '10' },
  { key: 'aove', name: 'Aceite de oliva virgen extra', category: 'Aceites', price: '32.00', qty: '5', unit: 'l', consume: 'ml', waste: '0' },
  { key: 'tomate', name: 'Tomate', category: 'Verdura', price: '12.00', qty: '5', unit: 'kg', consume: 'g', waste: '20' },
  { key: 'pollo', name: 'Pechuga de pollo', category: 'Carne', price: '38.00', qty: '5', unit: 'kg', consume: 'g', waste: '8' },
  { key: 'lechuga', name: 'Lechuga', category: 'Verdura', price: '1.20', qty: '1', unit: 'ud', consume: 'ud', waste: '25' },
  { key: 'queso', name: 'Queso de cabra', category: 'Huevos y lácteos', price: '19.50', qty: '1', unit: 'kg', consume: 'g', waste: '5' },
  { key: 'pan', name: 'Pan de hogaza', category: 'Panadería', price: '4.50', qty: '1', unit: 'kg', consume: 'g', waste: '5' },
  { key: 'salmon', name: 'Salmón fresco', category: 'Pescado', price: '21.00', qty: '1', unit: 'kg', consume: 'g', waste: '30' },
];

interface DemoRecipe {
  name: string;
  description: string;
  category: string;
  servings: number;
  price: string | null;
  lines: { key: string; qty: string; unit: UnitCode }[];
}

const DEMO_RECIPES: DemoRecipe[] = [
  {
    name: 'Tortilla de patatas',
    description: 'Tortilla jugosa con cebolla. Receta para 6 raciones.',
    category: 'Tapas',
    servings: 6,
    price: '3.50',
    lines: [
      { key: 'patata', qty: '800', unit: 'g' },
      { key: 'huevo', qty: '6', unit: 'ud' },
      { key: 'cebolla', qty: '200', unit: 'g' },
      { key: 'aove', qty: '150', unit: 'ml' },
    ],
  },
  {
    name: 'Ensalada de queso de cabra',
    description: 'Lechuga, tomate y queso de cabra con aceite de oliva.',
    category: 'Entrantes',
    servings: 1,
    price: '9.50',
    lines: [
      { key: 'tomate', qty: '150', unit: 'g' },
      { key: 'lechuga', qty: '0.25', unit: 'ud' },
      { key: 'queso', qty: '60', unit: 'g' },
      { key: 'aove', qty: '20', unit: 'ml' },
    ],
  },
  {
    name: 'Pechuga a la plancha con patatas',
    description: 'Pechuga de pollo con patatas panaderas.',
    category: 'Principales',
    servings: 1,
    price: '6.50',
    lines: [
      { key: 'pollo', qty: '200', unit: 'g' },
      { key: 'patata', qty: '250', unit: 'g' },
      { key: 'aove', qty: '15', unit: 'ml' },
    ],
  },
  {
    name: 'Salmón al horno',
    description: 'Lomo de salmón con patata y aceite de oliva.',
    category: 'Principales',
    servings: 1,
    price: '19.50',
    lines: [
      { key: 'salmon', qty: '220', unit: 'g' },
      { key: 'patata', qty: '200', unit: 'g' },
      { key: 'aove', qty: '10', unit: 'ml' },
    ],
  },
  {
    name: 'Tosta de tomate',
    description: 'Pan de hogaza con tomate y aceite. Sin precio de venta todavía.',
    category: 'Desayunos',
    servings: 1,
    price: null,
    lines: [
      { key: 'pan', qty: '80', unit: 'g' },
      { key: 'tomate', qty: '100', unit: 'g' },
      { key: 'aove', qty: '10', unit: 'ml' },
    ],
  },
];

export function buildDemoData(stamp: string, newId: () => string): { ingredients: Ingredient[]; recipes: Recipe[] } {
  const ids = new Map<string, string>();
  const ingredients: Ingredient[] = DEMO_INGREDIENTS.map((d) => {
    const id = newId();
    ids.set(d.key, id);
    return {
      id,
      name: d.name,
      category: d.category,
      supplier: null,
      supplierId: null,
      purchasePrice: d.price,
      purchaseQuantity: d.qty,
      purchaseUnit: d.unit,
      consumptionUnit: d.consume,
      wastePct: d.waste,
      priceUpdatedAt: stamp,
      stockBase: '0',
      minStockBase: '0',
      isDemo: true,
      createdAt: stamp,
      updatedAt: stamp,
    };
  });
  const recipes: Recipe[] = DEMO_RECIPES.map((r) => ({
    id: newId(),
    name: r.name,
    description: r.description,
    category: r.category,
    servings: r.servings,
    vatRatePct: '10',
    sellingPriceGross: r.price,
    targetFoodCostPct: '30',
    lines: r.lines.map((l) => ({ ingredientId: ids.get(l.key) as string, quantity: l.qty, unit: l.unit })),
    isDemo: true,
    createdAt: stamp,
    updatedAt: stamp,
  }));
  return { ingredients, recipes };
}
