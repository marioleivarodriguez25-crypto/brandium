/**
 * Aritmética decimal exacta para dinero.
 *
 * Representación: entero BigInt escalado por 10^12 (12 decimales internos).
 * Nunca se usan números de punto flotante en los cálculos.
 *
 * Reglas:
 *  - Suma/resta son exactas.
 *  - Multiplicación y división redondean al 12º decimal (mitad hacia fuera de cero).
 *  - Los resultados intermedios NO se redondean a céntimos; solo se redondea al mostrar
 *    (toFixed). Así los totales no acumulan errores de redondeo por línea.
 */
const SCALE_DIGITS = 12;
const SCALE = 10n ** BigInt(SCALE_DIGITS);
export class DecimalError extends Error {
    constructor(message) {
        super(message);
        this.name = 'DecimalError';
    }
}
/** Divide n/d redondeando a la mitad hacia fuera de cero. */
function divRound(n, d) {
    if (d === 0n)
        throw new DecimalError('División por cero');
    const negative = n < 0n !== d < 0n;
    const absN = n < 0n ? -n : n;
    const absD = d < 0n ? -d : d;
    let q = absN / absD;
    const r = absN % absD;
    if (r * 2n >= absD)
        q += 1n;
    return negative ? -q : q;
}
export class Decimal {
    /** Valor × 10^12. */
    units;
    constructor(units) {
        this.units = units;
    }
    static ZERO = new Decimal(0n);
    static ONE = new Decimal(SCALE);
    static HUNDRED = new Decimal(100n * SCALE);
    /**
     * Acepta "12.5", "12,5", "-3", números finitos u otro Decimal.
     * Rechaza vacíos, notación científica y texto no numérico.
     */
    static parse(input) {
        if (input instanceof Decimal)
            return input;
        let text;
        if (typeof input === 'number') {
            if (!Number.isFinite(input) || Math.abs(input) >= 1e15) {
                throw new DecimalError(`Número no válido: ${input}`);
            }
            text = String(input);
            if (/e/i.test(text))
                text = input.toFixed(SCALE_DIGITS);
        }
        else {
            text = input.trim();
        }
        const match = /^([+-])?(\d+)(?:[.,](\d+))?$/.exec(text);
        if (!match)
            throw new DecimalError(`Número no válido: "${String(input)}"`);
        const sign = match[1] === '-' ? -1n : 1n;
        const intPart = BigInt(match[2]);
        const frac = match[3] ?? '';
        let fracUnits;
        if (frac.length <= SCALE_DIGITS) {
            fracUnits = BigInt(frac.padEnd(SCALE_DIGITS, '0') || '0');
        }
        else {
            const kept = BigInt(frac.slice(0, SCALE_DIGITS));
            const nextDigit = Number(frac[SCALE_DIGITS]);
            fracUnits = nextDigit >= 5 ? kept + 1n : kept;
        }
        return new Decimal(sign * (intPart * SCALE + fracUnits));
    }
    static tryParse(input) {
        try {
            return Decimal.parse(input);
        }
        catch {
            return null;
        }
    }
    static fromInt(n) {
        if (!Number.isInteger(n))
            throw new DecimalError(`Se esperaba un entero: ${n}`);
        return new Decimal(BigInt(n) * SCALE);
    }
    add(other) {
        return new Decimal(this.units + Decimal.parse(other).units);
    }
    sub(other) {
        return new Decimal(this.units - Decimal.parse(other).units);
    }
    mul(other) {
        return new Decimal(divRound(this.units * Decimal.parse(other).units, SCALE));
    }
    div(other) {
        const divisor = Decimal.parse(other);
        if (divisor.units === 0n)
            throw new DecimalError('División por cero');
        return new Decimal(divRound(this.units * SCALE, divisor.units));
    }
    neg() {
        return new Decimal(-this.units);
    }
    abs() {
        return this.units < 0n ? this.neg() : this;
    }
    cmp(other) {
        const o = Decimal.parse(other).units;
        return this.units < o ? -1 : this.units > o ? 1 : 0;
    }
    eq(other) {
        return this.cmp(other) === 0;
    }
    lt(other) {
        return this.cmp(other) < 0;
    }
    lte(other) {
        return this.cmp(other) <= 0;
    }
    gt(other) {
        return this.cmp(other) > 0;
    }
    gte(other) {
        return this.cmp(other) >= 0;
    }
    isZero() {
        return this.units === 0n;
    }
    isNegative() {
        return this.units < 0n;
    }
    /** Redondea a `dp` decimales (mitad hacia fuera de cero). */
    round(dp) {
        if (!Number.isInteger(dp) || dp < 0 || dp > SCALE_DIGITS) {
            throw new DecimalError(`Decimales no válidos: ${dp}`);
        }
        const step = 10n ** BigInt(SCALE_DIGITS - dp);
        return new Decimal(divRound(this.units, step) * step);
    }
    /** Texto con exactamente `dp` decimales, p. ej. "12.50". Usa punto decimal. */
    toFixed(dp) {
        const rounded = this.round(dp);
        const negative = rounded.units < 0n;
        const abs = negative ? -rounded.units : rounded.units;
        const intPart = abs / SCALE;
        const fracFull = (abs % SCALE).toString().padStart(SCALE_DIGITS, '0');
        const frac = dp > 0 ? '.' + fracFull.slice(0, dp) : '';
        const isZeroAfterRounding = intPart === 0n && /^0*$/.test(fracFull.slice(0, dp));
        return `${negative && !isZeroAfterRounding ? '-' : ''}${intPart}${frac}`;
    }
    /** Representación exacta sin ceros finales ("0.1", "12", "-3.25"). Apta para JSON/BD. */
    toString() {
        const negative = this.units < 0n;
        const abs = negative ? -this.units : this.units;
        const intPart = abs / SCALE;
        const frac = (abs % SCALE).toString().padStart(SCALE_DIGITS, '0').replace(/0+$/, '');
        return `${negative ? '-' : ''}${intPart}${frac ? '.' + frac : ''}`;
    }
    /** Solo para gráficos/visualización. Nunca usar el resultado en cálculos financieros. */
    toNumber() {
        return Number(this.toString());
    }
    toJSON() {
        return this.toString();
    }
    static sum(values) {
        let total = 0n;
        for (const v of values)
            total += v.units;
        return new Decimal(total);
    }
}
