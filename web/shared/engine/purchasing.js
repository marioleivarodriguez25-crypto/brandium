import { Decimal } from "./decimal.js";
import { areCompatible, UNITS } from "./units.js";
/**
 * Motor de inventario y compras. Funciones puras, sin UI ni base de datos.
 *
 * Convenciones:
 *  - Todas las existencias se expresan en UNIDAD BASE (g, ml, ud) para que sumar y comparar sea exacto
 *    aunque el usuario introduzca kg, l o docenas.
 *  - Los precios de compra y los costes van SIN IVA.
 *  - Las existencias son producto FÍSICO (antes de merma de cocina), por eso el inventario se valora
 *    con el coste de compra, nunca con el coste por unidad útil de la receta.
 */
export class PurchasingError extends Error {
    constructor(message) {
        super(message);
        this.name = 'PurchasingError';
    }
}
// ───────────────────────── Unidades base ─────────────────────────
export function toBase(quantity, unit) {
    return quantity.mul(UNITS[unit].toBase);
}
export function fromBase(quantityBase, unit) {
    return quantityBase.div(UNITS[unit].toBase);
}
/** Unidad en la que se comparan precios de cada tipo de producto. */
export function comparableUnit(dimension) {
    return dimension === 'mass' ? 'kg' : dimension === 'volume' ? 'l' : 'ud';
}
/**
 * Estado del inventario (todo en unidad base):
 *  - out: existencias ≤ 0
 *  - low: hay un mínimo definido (> 0) y existencias ≤ mínimo (llegar al mínimo ya cuenta como bajo)
 *  - ok:  resto
 */
export function stockStatus(stockBase, minBase) {
    if (stockBase.lte(0))
        return 'out';
    if (minBase.gt(0) && stockBase.lte(minBase))
        return 'low';
    return 'ok';
}
/**
 * Valor estimado de las existencias = existencias × precio de compra / cantidad comprada.
 * Existencias negativas (autorizadas) valen 0: no restan valor al inventario.
 */
export function inventoryValue(input) {
    if (input.stockBase.lte(0))
        return Decimal.ZERO;
    const purchasedBase = toBase(input.purchaseQuantity, input.purchaseUnit);
    if (purchasedBase.lte(0))
        throw new PurchasingError('La cantidad comprada debe ser mayor que 0');
    return input.stockBase.mul(input.purchasePrice).div(purchasedBase);
}
/** Coste de compra por unidad de compra (precio ÷ cantidad), sin merma. */
export function purchaseCostPerUnit(purchasePrice, purchaseQuantity) {
    if (purchaseQuantity.lte(0))
        throw new PurchasingError('La cantidad comprada debe ser mayor que 0');
    return purchasePrice.div(purchaseQuantity);
}
/**
 * Variación CON SIGNO de las existencias (unidad base) para un movimiento:
 *  - purchase_in:   +cantidad          (solo lo genera la recepción de una compra)
 *  - manual_out:    −cantidad
 *  - waste (merma): −cantidad
 *  - adjustment:    ±cantidad según `direction` (el usuario dice cuánto sobra o falta)
 *  - correction:    cantidad = recuento real; variación = recuento − existencias actuales
 *  - void_reversal: −cantidad          (solo lo genera la anulación de una compra recibida)
 * La cantidad debe ser > 0 (≥ 0 en correction, donde 0 significa "no queda nada").
 */
export function movementDelta(input) {
    const { type, quantityBase: q } = input;
    if (type === 'correction') {
        if (q.isNegative())
            throw new PurchasingError('El recuento no puede ser negativo');
        return q.sub(input.currentStockBase);
    }
    if (q.lte(0))
        throw new PurchasingError('La cantidad debe ser mayor que 0');
    switch (type) {
        case 'purchase_in':
            return q;
        case 'manual_out':
        case 'waste':
        case 'void_reversal':
            return q.neg();
        case 'adjustment':
            if (input.direction !== 'in' && input.direction !== 'out') {
                throw new PurchasingError('Indica si el ajuste suma o resta existencias');
            }
            return input.direction === 'in' ? q : q.neg();
    }
}
/**
 * Importes de una línea, redondeados al céntimo como en una factura:
 *   neto = round2(cantidad × precio × (1 − descuento/100))
 *   IVA  = round2(neto × IVA/100)
 *   total = neto + IVA
 */
export function purchaseLineAmounts(line) {
    if (line.quantity.lte(0))
        throw new PurchasingError('La cantidad debe ser mayor que 0');
    if (line.unitPrice.isNegative())
        throw new PurchasingError('El precio no puede ser negativo');
    if (line.discountPct.isNegative() || line.discountPct.gt(100))
        throw new PurchasingError('El descuento debe estar entre 0 y 100');
    if (line.vatPct.isNegative())
        throw new PurchasingError('El IVA no puede ser negativo');
    const product = line.quantity.mul(line.unitPrice);
    const gross = product.round(2);
    const net = product.mul(Decimal.ONE.sub(line.discountPct.div(100))).round(2);
    const vat = net.mul(line.vatPct.div(100)).round(2);
    return { gross, discount: gross.sub(net), net, vat, total: net.add(vat) };
}
export function purchaseTotals(amounts) {
    return {
        gross: Decimal.sum(amounts.map((a) => a.gross)),
        discount: Decimal.sum(amounts.map((a) => a.discount)),
        net: Decimal.sum(amounts.map((a) => a.net)),
        vat: Decimal.sum(amounts.map((a) => a.vat)),
        total: Decimal.sum(amounts.map((a) => a.total)),
    };
}
/** Precio unitario efectivo (sin IVA, tras descuento) = precio × (1 − descuento/100). Sin redondear. */
export function effectiveUnitPrice(unitPrice, discountPct) {
    return unitPrice.mul(Decimal.ONE.sub(discountPct.div(100)));
}
/** Precio efectivo por unidad BASE (g, ml, ud) para una línea expresada en `unit`. */
export function effectivePricePerBase(unitPrice, discountPct, unit) {
    return effectiveUnitPrice(unitPrice, discountPct).div(UNITS[unit].toBase);
}
/**
 * Precio de compra de un ingrediente, con el formato que ya tiene (cantidad y unidad de compra),
 * equivalente a un precio efectivo por unidad de línea.
 *   p. ej. 2,50 €/kg con formato "5 kg" → 12,50 € por 5 kg
 * Se redondea a 4 decimales (0,0001 €).
 */
export function priceForIngredientFormat(input) {
    return input.pricePerBase.mul(toBase(input.purchaseQuantity, input.purchaseUnit)).round(4);
}
/**
 * Compara ofertas del MISMO tipo de producto en una unidad común. No compara el precio del envase:
 * 12 € por 5 kg (2,40 €/kg) frente a 26,40 € por 10 kg (2,64 €/kg).
 * Devuelve error si hay menos de dos ofertas, datos no válidos o unidades de distinto tipo
 * (peso con volumen, etc., que no se pueden comparar sin la densidad del producto).
 */
export function compareOffers(offers) {
    if (offers.length < 2)
        return { ok: false, error: 'Necesitas al menos dos ofertas para comparar' };
    for (const o of offers) {
        if (o.quantity.lte(0))
            return { ok: false, error: `"${o.label}": la cantidad debe ser mayor que 0` };
        if (o.price.isNegative())
            return { ok: false, error: `"${o.label}": el precio no puede ser negativo` };
        const d = o.discountPct ?? Decimal.ZERO;
        if (d.isNegative() || d.gt(100))
            return { ok: false, error: `"${o.label}": el descuento debe estar entre 0 y 100` };
    }
    const first = offers[0];
    const mismatch = offers.find((o) => !areCompatible(o.unit, first.unit));
    if (mismatch) {
        return {
            ok: false,
            error: `No se pueden comparar "${first.label}" (${UNITS[first.unit].symbol}) y "${mismatch.label}" (${UNITS[mismatch.unit].symbol}): unidades de distinto tipo (peso, volumen o unidades)`,
        };
    }
    const cmpUnit = comparableUnit(UNITS[first.unit].dimension);
    const rows = offers.map((o) => {
        const discountPct = o.discountPct ?? Decimal.ZERO;
        const perBase = o.price.mul(Decimal.ONE.sub(discountPct.div(100))).div(toBase(o.quantity, o.unit));
        return { o, discountPct, cost: perBase.mul(UNITS[cmpUnit].toBase) };
    });
    const min = rows.reduce((m, r) => (r.cost.lt(m) ? r.cost : m), rows[0].cost);
    const results = rows
        .map((r) => ({
        label: r.o.label,
        price: r.o.price,
        quantity: r.o.quantity,
        unit: r.o.unit,
        discountPct: r.discountPct,
        costPerComparable: r.cost,
        cheapest: r.cost.eq(min),
        differencePct: min.gt(0) ? r.cost.sub(min).div(min).mul(100) : null,
    }))
        .sort((a, b) => a.costPerComparable.cmp(b.costPerComparable));
    return { ok: true, comparableUnit: cmpUnit, results };
}
