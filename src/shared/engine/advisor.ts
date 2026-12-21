import { Decimal } from './decimal.ts';

/**
 * Brandium AI: asistente BASADO EN REGLAS (no usa ningún modelo de lenguaje).
 * Funciones puras: reciben una foto de los datos del negocio y devuelven hallazgos o respuestas.
 *
 * Cada cifra se etiqueta según su origen para no mezclar certezas:
 *  - real: dato registrado o calculado exactamente a partir de datos registrados.
 *  - estimate: aproximación (por ejemplo, la materia prima se estima con las compras recibidas).
 *  - missing: dato que falta; se dice qué falta en vez de inventarlo.
 */

export type Basis = 'real' | 'estimate' | 'missing';
export type Severity = 'critical' | 'warning' | 'info' | 'good';
export type Area = 'kitchen' | 'inventory' | 'purchases' | 'finance';

export interface Fact {
  label: string;
  value: string;
  basis: Basis;
}

export interface Insight {
  id: string;
  severity: Severity;
  area: Area;
  title: string;
  detail: string;
  facts: Fact[];
  action: { label: string; href: string } | null;
}

// ───────────── Datos de entrada (foto del negocio) ─────────────

export interface AdvisorRecipe {
  id: string;
  name: string;
  /** Null si el plato no tiene precio de venta. */
  foodCostPct: string | null;
  targetFoodCostPct: string;
  costPerServing: string;
  marginPct: string | null;
  marginPerServing: string | null;
}

export interface AdvisorPriceAlert {
  name: string;
  changePct: string;
  recipes: { name: string; costIncreasePerServing: string }[];
}

export interface AdvisorStock {
  name: string;
  /** Local de la alerta de stock (mínimo por local); null si no se conoce. */
  locationName?: string | null;
  status: 'ok' | 'low' | 'out';
  stock: string;
  minStock: string;
  unit: string;
}

export interface AdvisorPending {
  supplier: string;
  date: string;
  total: string;
  ageDays: number;
}

export interface AdvisorSupplierGap {
  ingredient: string;
  unit: string;
  cheapest: { supplier: string; cost: string };
  priciest: { supplier: string; cost: string };
  /** (más caro − más barato) / más barato × 100 */
  gapPct: string;
}

export interface AdvisorMonth {
  month: string;
  income: string;
  rawMaterials: string;
  expenses: string;
  result: string;
  resultPct: string | null;
  foodCostPct: string | null;
  incomeCount: number;
  expenseCount: number;
}

export interface AdvisorCategory {
  category: string;
  amount: string;
}

export interface AdvisorFinance {
  /** Si hay algún apunte de ingresos o gastos registrado. */
  hasEntries: boolean;
  /** Último mes COMPLETO y el anterior. */
  last: AdvisorMonth;
  prev: AdvisorMonth;
  /** Mes en curso (incompleto). */
  current: AdvisorMonth;
  lastExpenses: AdvisorCategory[];
  prevExpenses: AdvisorCategory[];
}

export interface AdvisorInput {
  recipes: AdvisorRecipe[];
  priceAlerts: AdvisorPriceAlert[];
  stock: AdvisorStock[];
  /** Ingredientes sin ningún movimiento de inventario: su stock es DESCONOCIDO, no "cero". */
  untrackedStock: string[];
  pending: AdvisorPending[];
  supplierGaps: AdvisorSupplierGap[];
  finance: AdvisorFinance;
}

// ───────────── Formato en español ─────────────

const eur = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const num1 = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 0, maximumFractionDigits: 1 });
const numAuto = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 3 });
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

export const fmtEur = (v: string | Decimal): string => eur.format(Number((typeof v === 'string' ? Decimal.parse(v) : v).toFixed(2)));
export const fmtPct = (v: string | Decimal): string => `${num1.format(Number((typeof v === 'string' ? Decimal.parse(v) : v).toFixed(1)))} %`;
export const fmtNum = (v: string | Decimal): string => numAuto.format(Number((typeof v === 'string' ? Decimal.parse(v) : v).toFixed(3)));
export const monthLabel = (ym: string): string => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

const D = (v: string): Decimal => Decimal.parse(v);
const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2, good: 3 };

export const THRESHOLDS = {
  /** Subida de gasto por categoría que se considera relevante. */
  expenseJumpPct: 30,
  expenseJumpMinEur: 100,
  /** Caída de ingresos entre meses completos. */
  incomeDropPct: 15,
  /** Diferencia entre proveedores para avisar. */
  supplierGapPct: 5,
  /** Días a partir de los cuales una compra pendiente se considera olvidada. */
  pendingDays: 7,
  /** Puntos de food cost real por encima del objetivo medio para avisar. */
  foodCostPoints: 5,
} as const;

const names = (xs: string[], max = 3): string => {
  const shown = xs.slice(0, max).join(', ');
  return xs.length > max ? `${shown} y ${xs.length - max} más` : shown;
};

// ───────────── Detección de hallazgos ─────────────

export function buildInsights(input: AdvisorInput): Insight[] {
  const out: Insight[] = [];
  const f = input.finance;

  // — Cocina —
  const priced = input.recipes.filter((r) => r.foodCostPct !== null);
  const above = priced
    .map((r) => ({ r, gap: D(r.foodCostPct as string).sub(r.targetFoodCostPct) }))
    .filter((x) => x.gap.gt(0))
    .sort((a, b) => b.gap.cmp(a.gap));
  if (above.length > 0) {
    const worst = above[0]!;
    out.push({
      id: 'dishes-above-target',
      severity: worst.gap.gt(10) ? 'critical' : 'warning',
      area: 'kitchen',
      title: above.length === 1 ? `${worst.r.name} supera su food cost objetivo` : `${above.length} platos superan su food cost objetivo`,
      detail: `El que más se desvía es ${worst.r.name}: ${fmtPct(worst.r.foodCostPct as string)} frente a un objetivo del ${fmtPct(worst.r.targetFoodCostPct)}. Puedes revisar su precio de venta o su receta.`,
      facts: above.slice(0, 3).map((x) => ({ label: x.r.name, value: `${fmtPct(x.r.foodCostPct as string)} (objetivo ${fmtPct(x.r.targetFoodCostPct)})`, basis: 'real' as const })),
      action: { label: 'Ver rentabilidad', href: '#/kitchen/profitability' },
    });
  }
  const unpriced = input.recipes.filter((r) => r.foodCostPct === null);
  if (unpriced.length > 0) {
    out.push({
      id: 'dishes-no-price',
      severity: 'info',
      area: 'kitchen',
      title: unpriced.length === 1 ? `${unpriced[0]!.name} no tiene precio de venta` : `${unpriced.length} platos no tienen precio de venta`,
      detail: 'Sin precio no puedo calcular su food cost ni su margen. Solo conozco su coste por ración.',
      facts: [{ label: 'Platos sin precio', value: names(unpriced.map((r) => r.name)), basis: 'missing' }],
      action: { label: 'Ver platos', href: '#/kitchen/recipes' },
    });
  }
  if (input.priceAlerts.length > 0) {
    const top = input.priceAlerts[0]!;
    const affected = [...new Set(input.priceAlerts.flatMap((a) => a.recipes.map((r) => r.name)))];
    out.push({
      id: 'price-rises',
      severity: 'warning',
      area: 'kitchen',
      title: input.priceAlerts.length === 1 ? `${top.name} ha subido de coste` : `${input.priceAlerts.length} ingredientes han subido de coste`,
      detail: `${top.name} sube un ${fmtPct(top.changePct)}.${affected.length ? ` Afecta a ${names(affected)}.` : ' No lo usa ningún plato.'} Tus precios de venta no se han tocado.`,
      facts: input.priceAlerts.slice(0, 3).map((a) => ({ label: a.name, value: `+${fmtPct(a.changePct)}`, basis: 'real' as const })),
      action: { label: 'Ver ingredientes', href: '#/kitchen/ingredients' },
    });
  }

  // — Inventario —
  const out0 = input.stock.filter((s) => s.status === 'out');
  const low = input.stock.filter((s) => s.status === 'low');
  if (out0.length > 0) {
    out.push({
      id: 'stock-out',
      severity: 'critical',
      area: 'inventory',
      title: out0.length === 1 ? `${out0[0]!.name} está agotado` : `${out0.length} ingredientes agotados`,
      detail: `Sin existencias: ${names(out0.map((s) => s.name))}. Si los usas en tus platos, hay que reponerlos.`,
      facts: out0.slice(0, 3).map((s) => ({ label: s.locationName ? `${s.name} (${s.locationName})` : s.name, value: `${fmtNum(s.stock)} ${s.unit}`, basis: 'real' as const })),
      action: { label: 'Ver inventario', href: '#/inventory' },
    });
  }
  if (low.length > 0) {
    out.push({
      id: 'stock-low',
      severity: 'warning',
      area: 'inventory',
      title: low.length === 1 ? `${low[0]!.name} tiene stock bajo` : `${low.length} ingredientes con stock bajo`,
      detail: `Han llegado a su stock mínimo: ${names(low.map((s) => s.name))}.`,
      facts: low.slice(0, 3).map((s) => ({ label: s.locationName ? `${s.name} (${s.locationName})` : s.name, value: `${fmtNum(s.stock)} ${s.unit} (mínimo ${fmtNum(s.minStock)})`, basis: 'real' as const })),
      action: { label: 'Ver inventario', href: '#/inventory' },
    });
  }

  if (input.untrackedStock.length > 0) {
    out.push({
      id: 'stock-untracked',
      severity: 'info',
      area: 'inventory',
      title: input.untrackedStock.length === 1 ? `${input.untrackedStock[0]} no tiene existencias registradas` : `${input.untrackedStock.length} ingredientes no tienen existencias registradas`,
      detail: 'No sé si están agotados o simplemente no has registrado su stock, así que no te aviso de reponerlos. Registra una compra recibida o un ajuste de inventario para que pueda vigilarlos.',
      facts: [{ label: 'Sin existencias registradas', value: names(input.untrackedStock), basis: 'missing' }],
      action: { label: 'Ver inventario', href: '#/inventory' },
    });
  }

  // — Compras —
  const old = input.pending.filter((p) => p.ageDays >= THRESHOLDS.pendingDays).sort((a, b) => b.ageDays - a.ageDays);
  if (old.length > 0) {
    out.push({
      id: 'purchases-pending-old',
      severity: 'info',
      area: 'purchases',
      title: old.length === 1 ? 'Una compra lleva días sin recibirse' : `${old.length} compras llevan días sin recibirse`,
      detail: `Mientras estén pendientes no suman existencias ni actualizan costes. La más antigua es de ${old[0]!.supplier} (${old[0]!.ageDays} días).`,
      facts: old.slice(0, 3).map((p) => ({ label: `${p.supplier} · ${p.date}`, value: fmtEur(p.total), basis: 'real' as const })),
      action: { label: 'Ver compras', href: '#/purchases/orders' },
    });
  }
  const gaps = input.supplierGaps.filter((g) => D(g.gapPct).gte(THRESHOLDS.supplierGapPct)).sort((a, b) => D(b.gapPct).cmp(a.gapPct));
  if (gaps.length > 0) {
    const g = gaps[0]!;
    out.push({
      id: 'supplier-gap',
      severity: 'info',
      area: 'purchases',
      title: `${g.ingredient}: hasta un ${fmtPct(g.gapPct)} de diferencia entre proveedores`,
      detail: `${g.cheapest.supplier} fue más barato (${fmtEur(g.cheapest.cost)}/${g.unit}) que ${g.priciest.supplier} (${fmtEur(g.priciest.cost)}/${g.unit}) en su última compra. Compara también plazos y calidad antes de cambiar.`,
      facts: gaps.slice(0, 3).map((x) => ({ label: x.ingredient, value: `${fmtPct(x.gapPct)} entre ${x.cheapest.supplier} y ${x.priciest.supplier}`, basis: 'real' as const })),
      action: { label: 'Abrir comparador', href: '#/purchases/compare' },
    });
  }

  // — Finanzas —
  const lbl = monthLabel(f.last.month);
  if (!f.hasEntries) {
    out.push({
      id: 'finance-no-data',
      severity: 'info',
      area: 'finance',
      title: 'Aún no hay ingresos ni gastos registrados',
      detail: 'Sin ellos no puedo decirte si ganas dinero. Solo conozco tus costes de cocina y tus compras.',
      facts: [{ label: 'Ingresos y gastos', value: 'Sin registrar', basis: 'missing' }],
      action: { label: 'Registrar movimientos', href: '#/finance/entries' },
    });
  } else {
    if (f.last.incomeCount === 0) {
      out.push({
        id: 'finance-no-income',
        severity: 'info',
        area: 'finance',
        title: `No hay ingresos registrados en ${lbl}`,
        detail: `Sin ingresos no puedo calcular el margen ni el food cost real de ${lbl}. ¿Falta apuntar las ventas?`,
        facts: [{ label: `Ingresos de ${lbl}`, value: 'Sin registrar', basis: 'missing' }],
        action: { label: 'Registrar ingresos', href: '#/finance/entries' },
      });
    } else {
      if (D(f.last.result).isNegative()) {
        out.push({
          id: 'result-negative',
          severity: 'critical',
          area: 'finance',
          title: `${lbl} cerró con pérdidas`,
          detail: `Ingresos ${fmtEur(f.last.income)}, materia prima ${fmtEur(f.last.rawMaterials)} y gastos ${fmtEur(f.last.expenses)}. La materia prima es una estimación con las compras recibidas.`,
          facts: [
            { label: 'Ingresos', value: fmtEur(f.last.income), basis: 'real' },
            { label: 'Materia prima', value: fmtEur(f.last.rawMaterials), basis: 'estimate' },
            { label: 'Gastos', value: fmtEur(f.last.expenses), basis: 'real' },
            { label: 'Resultado', value: fmtEur(f.last.result), basis: 'estimate' },
          ],
          action: { label: 'Ver resumen', href: '#/finance/summary' },
        });
      }
      const targets = input.recipes.map((r) => D(r.targetFoodCostPct));
      if (f.last.foodCostPct !== null && targets.length > 0) {
        const avgTarget = Decimal.sum(targets).div(targets.length);
        if (D(f.last.foodCostPct).gt(avgTarget.add(THRESHOLDS.foodCostPoints))) {
          out.push({
            id: 'food-cost-real-high',
            severity: 'warning',
            area: 'finance',
            title: `El food cost real de ${lbl} fue alto`,
            detail: `Las compras recibidas fueron el ${fmtPct(f.last.foodCostPct)} de los ingresos, frente a un objetivo medio del ${fmtPct(avgTarget)}. Es una estimación: no descuenta lo que quedó en almacén ni incluye mermas no registradas.`,
            facts: [{ label: 'Materia prima / ingresos', value: fmtPct(f.last.foodCostPct), basis: 'estimate' }, { label: 'Objetivo medio de tus platos', value: fmtPct(avgTarget), basis: 'real' }],
            action: { label: 'Ver resumen', href: '#/finance/summary' },
          });
        }
      }
      const prevIncome = D(f.prev.income);
      if (prevIncome.gt(0) && f.prev.incomeCount > 0) {
        const change = D(f.last.income).sub(prevIncome).div(prevIncome).mul(100);
        if (change.lte(-THRESHOLDS.incomeDropPct)) {
          out.push({
            id: 'income-drop',
            severity: 'warning',
            area: 'finance',
            title: `Los ingresos de ${lbl} bajaron un ${fmtPct(change.abs())}`,
            detail: `Pasaron de ${fmtEur(f.prev.income)} en ${monthLabel(f.prev.month)} a ${fmtEur(f.last.income)}. Comprueba que estén todas las ventas apuntadas antes de sacar conclusiones.`,
            facts: [{ label: monthLabel(f.prev.month), value: fmtEur(f.prev.income), basis: 'real' }, { label: lbl, value: fmtEur(f.last.income), basis: 'real' }],
            action: { label: 'Ver movimientos', href: '#/finance/entries' },
          });
        }
      }
    }
    const prevByCat = new Map(f.prevExpenses.map((c) => [c.category, D(c.amount)]));
    const jumps = f.lastExpenses
      .map((c) => ({ category: c.category, now: D(c.amount), before: prevByCat.get(c.category) ?? Decimal.ZERO }))
      .filter((x) => x.before.gt(0) && x.now.sub(x.before).gte(THRESHOLDS.expenseJumpMinEur) && x.now.sub(x.before).div(x.before).mul(100).gte(THRESHOLDS.expenseJumpPct))
      .sort((a, b) => b.now.sub(b.before).cmp(a.now.sub(a.before)));
    if (jumps.length > 0) {
      const j = jumps[0]!;
      out.push({
        id: 'expense-jump',
        severity: 'warning',
        area: 'finance',
        title: `${j.category} subió mucho en ${lbl}`,
        detail: `Pasó de ${fmtEur(j.before)} a ${fmtEur(j.now)} (+${fmtPct(j.now.sub(j.before).div(j.before).mul(100))}). Puede ser un gasto puntual; conviene revisarlo.`,
        facts: jumps.slice(0, 3).map((x) => ({ label: x.category, value: `${fmtEur(x.before)} → ${fmtEur(x.now)}`, basis: 'real' as const })),
        action: { label: 'Ver gastos', href: '#/finance/entries' },
      });
    }
    if (f.current.incomeCount > 0 && D(f.current.result).isNegative()) {
      out.push({
        id: 'current-month-negative',
        severity: 'info',
        area: 'finance',
        title: `${monthLabel(f.current.month)} va con resultado negativo (mes sin terminar)`,
        detail: 'Todavía faltan ventas por registrar y compras por recibir: no es una conclusión, solo un aviso.',
        facts: [{ label: 'Resultado hasta hoy', value: fmtEur(f.current.result), basis: 'estimate' }],
        action: { label: 'Ver resumen', href: '#/finance/summary' },
      });
    }
  }

  const sorted = out.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  // "Todo bien" solo si no hay NINGÚN hallazgo: un aviso informativo (p. ej. datos que faltan) no es "todo bien".
  if (sorted.length === 0) {
    sorted.push({
      id: 'all-good',
      severity: 'good',
      area: 'kitchen',
      title: 'No detecto problemas con los datos que tengo',
      detail: 'Revisé food cost, subidas de precio, existencias, compras y finanzas. Eso no garantiza que todo esté bien: solo veo lo que has registrado.',
      facts: [],
      action: null,
    });
  }
  return sorted;
}

// ───────────── Preguntas en lenguaje natural (por palabras clave) ─────────────

export type Intent = 'attention' | 'summary' | 'dishes' | 'prices' | 'stock' | 'suppliers' | 'expenses';

export interface Answer {
  /** false si no se ha entendido la pregunta: la respuesta explica qué sí se puede preguntar. */
  understood: boolean;
  intent: Intent | null;
  title: string;
  paragraphs: string[];
  facts: Fact[];
  action: { label: string; href: string } | null;
}

export const SUGGESTED_QUESTIONS = [
  '¿Qué debería revisar hoy?',
  '¿Cómo voy este mes?',
  '¿Qué platos son menos rentables?',
  '¿Qué ingredientes han subido de precio?',
  '¿Qué tengo que reponer?',
  '¿Dónde compro más barato?',
  '¿En qué gasto más?',
] as const;

/** Minúsculas y sin tildes, para comparar texto sin que importe cómo se escribió. */
export function normalizeText(s: string): string {
  return s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9% ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const KEYWORDS: Record<Intent, string[]> = {
  attention: ['revis', 'problema', 'alerta', 'aviso', 'importante', 'urgente', 'prioridad', 'mejorar', 'que hago', 'hoy'],
  summary: ['resultado', 'beneficio', 'perdida', 'ganan', 'como voy', 'como va', 'resumen', 'rentab negocio', 'ingresos', 'este mes', 'mes'],
  dishes: ['plato', 'rentable', 'margen', 'food cost', 'foodcost', 'carta', 'receta', 'menos', 'mas rentables'],
  prices: ['subido', 'subida', 'sube', 'suben', 'encarec', 'aument', 'inflacion', 'caro', 'precio'],
  stock: ['stock', 'existencia', 'repon', 'falta', 'agotad', 'almacen', 'quedan', 'inventario'],
  suppliers: ['proveedor', 'barato', 'compar', 'ahorr', 'compro'],
  expenses: ['gasto', 'alquiler', 'personal', 'nomina', 'fijo', 'gasto mas'],
};
// En empate gana el primero de esta lista (las preguntas más concretas primero).
const PRIORITY: Intent[] = ['stock', 'suppliers', 'prices', 'dishes', 'expenses', 'summary', 'attention'];

export function detectIntent(question: string): Intent | null {
  const q = normalizeText(question);
  if (!q) return null;
  let best: { intent: Intent; score: number } | null = null;
  for (const intent of PRIORITY) {
    const score = KEYWORDS[intent].reduce((n, k) => n + (q.includes(k) ? 1 : 0), 0);
    if (score > 0 && (!best || score > best.score)) best = { intent, score };
  }
  return best?.intent ?? null;
}

const help = (): Answer => ({
  understood: false,
  intent: null,
  title: 'No he entendido la pregunta',
  paragraphs: [
    'Soy un asistente basado en reglas, no un modelo de lenguaje: respondo a un conjunto de preguntas sobre tus platos, precios, existencias, proveedores, gastos y resultado.',
    `Prueba con: ${SUGGESTED_QUESTIONS.join(' · ')}`,
  ],
  facts: [],
  action: null,
});

export function answerQuestion(question: string, input: AdvisorInput): Answer {
  const intent = detectIntent(question);
  if (!intent) return help();
  const f = input.finance;
  const lbl = monthLabel(f.last.month);

  switch (intent) {
    case 'attention': {
      const top = buildInsights(input).slice(0, 4);
      const real = top.filter((i) => i.severity !== 'good');
      return {
        understood: true, intent, title: real.length ? 'Esto es lo que revisaría primero' : 'Con tus datos no veo nada urgente',
        paragraphs: real.length ? real.map((i, n) => `${n + 1}. ${i.title}. ${i.detail}`) : [top[0]?.detail ?? 'No hay hallazgos.'],
        facts: [], action: real[0]?.action ?? null,
      };
    }
    case 'summary': {
      if (!f.hasEntries || f.last.incomeCount === 0) {
        return {
          understood: true, intent, title: `No puedo decirte cómo fue ${lbl}`,
          paragraphs: [`No hay ingresos registrados en ${lbl}, así que no puedo calcular el resultado ni el margen. Registra tus ventas y te lo calculo.`],
          facts: [{ label: `Ingresos de ${lbl}`, value: 'Sin registrar', basis: 'missing' }], action: { label: 'Registrar ingresos', href: '#/finance/entries' },
        };
      }
      const r = D(f.last.result);
      const cur = f.current;
      return {
        understood: true, intent, title: `${lbl}: ${r.isNegative() ? 'pérdidas' : 'beneficio'} de ${fmtEur(r.abs())}`,
        paragraphs: [
          `Ingresos ${fmtEur(f.last.income)}, materia prima ${fmtEur(f.last.rawMaterials)} y gastos ${fmtEur(f.last.expenses)}.${f.last.resultPct !== null ? ` Margen: ${fmtPct(f.last.resultPct)}.` : ''}`,
          cur.incomeCount + cur.expenseCount > 0 ? `${monthLabel(cur.month)} aún no ha terminado: hasta hoy llevas ${fmtEur(cur.income)} de ingresos y ${fmtEur(cur.result)} de resultado.` : `${monthLabel(cur.month)} aún no tiene movimientos.`,
          'La materia prima es una estimación (compras recibidas del mes), no el consumo real.',
        ],
        facts: [
          { label: 'Ingresos', value: fmtEur(f.last.income), basis: 'real' }, { label: 'Materia prima', value: fmtEur(f.last.rawMaterials), basis: 'estimate' },
          { label: 'Gastos', value: fmtEur(f.last.expenses), basis: 'real' }, { label: 'Resultado', value: fmtEur(f.last.result), basis: 'estimate' },
        ],
        action: { label: 'Ver resumen', href: '#/finance/summary' },
      };
    }
    case 'dishes': {
      const priced = input.recipes.filter((r) => r.marginPct !== null).sort((a, b) => D(a.marginPct as string).cmp(b.marginPct as string));
      if (priced.length === 0) {
        return { understood: true, intent, title: 'No puedo ordenar tus platos por rentabilidad', paragraphs: ['Ningún plato tiene precio de venta, y sin precio no hay margen.'], facts: [{ label: 'Precios de venta', value: 'Sin definir', basis: 'missing' }], action: { label: 'Ver platos', href: '#/kitchen/recipes' } };
      }
      const worst = priced.slice(0, 3);
      const best = priced[priced.length - 1]!;
      const unpriced = input.recipes.length - priced.length;
      return {
        understood: true, intent, title: `${worst[0]!.name} es tu plato menos rentable`,
        paragraphs: [
          `Por margen sobre el precio sin IVA, los menos rentables son ${names(worst.map((r) => `${r.name} (${fmtPct(r.marginPct as string)})`), 3)}. El más rentable es ${best.name} (${fmtPct(best.marginPct as string)}).`,
          unpriced > 0 ? `${unpriced} ${unpriced === 1 ? 'plato no tiene' : 'platos no tienen'} precio de venta y no entra${unpriced === 1 ? '' : 'n'} en la comparación.` : 'Todos tus platos tienen precio de venta.',
        ],
        facts: worst.map((r) => ({ label: r.name, value: `margen ${fmtPct(r.marginPct as string)} · food cost ${fmtPct(r.foodCostPct ?? '0')}`, basis: 'real' as const })),
        action: { label: 'Ver rentabilidad', href: '#/kitchen/profitability' },
      };
    }
    case 'prices': {
      if (input.priceAlerts.length === 0) {
        return { understood: true, intent, title: 'No hay subidas de coste recientes', paragraphs: ['Ningún ingrediente ha subido por encima del umbral de aviso desde su registro anterior. Solo veo los precios que has actualizado o recibido en compras.'], facts: [], action: { label: 'Ver ingredientes', href: '#/kitchen/ingredients' } };
      }
      return {
        understood: true, intent, title: `${input.priceAlerts.length} ${input.priceAlerts.length === 1 ? 'ingrediente ha subido' : 'ingredientes han subido'} de coste`,
        paragraphs: input.priceAlerts.slice(0, 4).map((a) => `${a.name}: +${fmtPct(a.changePct)}.${a.recipes.length ? ` Afecta a ${names(a.recipes.map((r) => r.name))}.` : ''}`),
        facts: input.priceAlerts.slice(0, 4).map((a) => ({ label: a.name, value: `+${fmtPct(a.changePct)}`, basis: 'real' as const })),
        action: { label: 'Ver ingredientes', href: '#/kitchen/ingredients' },
      };
    }
    case 'stock': {
      const need = input.stock.filter((s) => s.status !== 'ok').sort((a, b) => (a.status === b.status ? a.name.localeCompare(b.name, 'es') : a.status === 'out' ? -1 : 1));
      if (need.length === 0) {
        const un = input.untrackedStock.length;
        return {
          understood: true, intent, title: 'No hay nada que reponer con los datos que tengo',
          paragraphs: ['Ningún ingrediente con existencias registradas está agotado ni por debajo de su stock mínimo. Si un ingrediente no tiene mínimo definido, no puedo avisarte de su stock.', ...(un > 0 ? [`${un} ${un === 1 ? 'ingrediente no tiene' : 'ingredientes no tienen'} existencias registradas, así que no sé cómo están.`] : [])],
          facts: un > 0 ? [{ label: 'Sin existencias registradas', value: names(input.untrackedStock), basis: 'missing' }] : [], action: { label: 'Ver inventario', href: '#/inventory' },
        };
      }
      return {
        understood: true, intent, title: `Hay que reponer ${need.length} ${need.length === 1 ? 'ingrediente' : 'ingredientes'}`,
        paragraphs: [need.map((s) => `${s.name}${s.locationName ? ` en ${s.locationName}` : ''} (${s.status === 'out' ? 'agotado' : `${fmtNum(s.stock)} ${s.unit}, mínimo ${fmtNum(s.minStock)}`})`).join(' · ')],
        facts: need.slice(0, 6).map((s) => ({ label: s.locationName ? `${s.name} (${s.locationName})` : s.name, value: `${fmtNum(s.stock)} ${s.unit}`, basis: 'real' as const })),
        action: { label: 'Ver inventario', href: '#/inventory' },
      };
    }
    case 'suppliers': {
      const q = normalizeText(question);
      const gaps = input.supplierGaps.slice().sort((a, b) => D(b.gapPct).cmp(a.gapPct));
      const mentioned = gaps.filter((g) => q.includes(normalizeText(g.ingredient)));
      const list = mentioned.length ? mentioned : gaps;
      if (list.length === 0) {
        return { understood: true, intent, title: 'Aún no puedo comparar proveedores', paragraphs: ['Necesito compras recibidas del mismo ingrediente a al menos dos proveedores distintos. Hasta entonces no hay nada que comparar.'], facts: [{ label: 'Compras a varios proveedores', value: 'Insuficientes', basis: 'missing' }], action: { label: 'Ver compras', href: '#/purchases/orders' } };
      }
      return {
        understood: true, intent, title: mentioned.length ? `Comparación de ${list[0]!.ingredient}` : 'Dónde hay más diferencia entre proveedores',
        paragraphs: list.slice(0, 4).map((g) => `${g.ingredient}: ${g.cheapest.supplier} a ${fmtEur(g.cheapest.cost)}/${g.unit} frente a ${g.priciest.supplier} a ${fmtEur(g.priciest.cost)}/${g.unit} (${fmtPct(g.gapPct)} de diferencia). Se compara el precio de la última compra de cada uno.`),
        facts: list.slice(0, 4).map((g) => ({ label: g.ingredient, value: `${fmtPct(g.gapPct)} de diferencia`, basis: 'real' as const })),
        action: { label: 'Abrir comparador', href: '#/purchases/compare' },
      };
    }
    case 'expenses': {
      const rows = f.lastExpenses.slice().sort((a, b) => D(b.amount).cmp(a.amount));
      if (rows.length === 0) {
        return { understood: true, intent, title: `No hay gastos registrados en ${lbl}`, paragraphs: ['Sin gastos apuntados no puedo decirte en qué se va el dinero. La materia prima se ve aparte, en Compras.'], facts: [{ label: `Gastos de ${lbl}`, value: 'Sin registrar', basis: 'missing' }], action: { label: 'Registrar gastos', href: '#/finance/entries' } };
      }
      const total = Decimal.sum(rows.map((r) => D(r.amount)));
      const top = rows[0]!;
      return {
        understood: true, intent, title: `En ${lbl} gastaste más en ${top.category}`,
        paragraphs: [`${top.category} fue el ${fmtPct(D(top.amount).div(total).mul(100))} de tus gastos (${fmtEur(top.amount)} de ${fmtEur(total)}). La materia prima no está incluida.`],
        facts: rows.slice(0, 5).map((r) => ({ label: r.category, value: fmtEur(r.amount), basis: 'real' as const })),
        action: { label: 'Ver resumen', href: '#/finance/summary' },
      };
    }
  }
}
