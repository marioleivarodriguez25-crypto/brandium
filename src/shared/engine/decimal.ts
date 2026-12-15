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
  constructor(message: string) {
    super(message);
    this.name = 'DecimalError';
  }
}

/** Divide n/d redondeando a la mitad hacia fuera de cero. */
function divRound(n: bigint, d: bigint): bigint {
  if (d === 0n) throw new DecimalError('División por cero');
  const negative = n < 0n !== d < 0n;
  const absN = n < 0n ? -n : n;
  const absD = d < 0n ? -d : d;
  let q = absN / absD;
  const r = absN % absD;
  if (r * 2n >= absD) q += 1n;
  return negative ? -q : q;
}

export type DecimalInput = string | number | Decimal;

export class Decimal {
  /** Valor × 10^12. */
  readonly units: bigint;

  private constructor(units: bigint) {
    this.units = units;
  }

  static readonly ZERO = new Decimal(0n);
  static readonly ONE = new Decimal(SCALE);
  static readonly HUNDRED = new Decimal(100n * SCALE);

  /**
   * Acepta "12.5", "12,5", "-3", números finitos u otro Decimal.
   * Rechaza vacíos, notación científica y texto no numérico.
   */
  static parse(input: DecimalInput): Decimal {
    if (input instanceof Decimal) return input;
    let text: string;
    if (typeof input === 'number') {
      if (!Number.isFinite(input) || Math.abs(input) >= 1e15) {
        throw new DecimalError(`Número no válido: ${input}`);
      }
      text = String(input);
      if (/e/i.test(text)) text = input.toFixed(SCALE_DIGITS);
    } else {
      text = input.trim();
    }
    const match = /^([+-])?(\d+)(?:[.,](\d+))?$/.exec(text);
    if (!match) throw new DecimalError(`Número no válido: "${String(input)}"`);
    const sign = match[1] === '-' ? -1n : 1n;
    const intPart = BigInt(match[2] as string);
    const frac = match[3] ?? '';
    let fracUnits: bigint;
    if (frac.length <= SCALE_DIGITS) {
      fracUnits = BigInt(frac.padEnd(SCALE_DIGITS, '0') || '0');
    } else {
      const kept = BigInt(frac.slice(0, SCALE_DIGITS));
      const nextDigit = Number(frac[SCALE_DIGITS]);
      fracUnits = nextDigit >= 5 ? kept + 1n : kept;
    }
    return new Decimal(sign * (intPart * SCALE + fracUnits));
  }

  static tryParse(input: DecimalInput): Decimal | null {
    try {
      return Decimal.parse(input);
    } catch {
      return null;
    }
  }

  static fromInt(n: number): Decimal {
    if (!Number.isInteger(n)) throw new DecimalError(`Se esperaba un entero: ${n}`);
    return new Decimal(BigInt(n) * SCALE);
  }

  add(other: DecimalInput): Decimal {
    return new Decimal(this.units + Decimal.parse(other).units);
  }

  sub(other: DecimalInput): Decimal {
    return new Decimal(this.units - Decimal.parse(other).units);
  }

  mul(other: DecimalInput): Decimal {
    return new Decimal(divRound(this.units * Decimal.parse(other).units, SCALE));
  }

  div(other: DecimalInput): Decimal {
    const divisor = Decimal.parse(other);
    if (divisor.units === 0n) throw new DecimalError('División por cero');
    return new Decimal(divRound(this.units * SCALE, divisor.units));
  }

  neg(): Decimal {
    return new Decimal(-this.units);
  }

  abs(): Decimal {
    return this.units < 0n ? this.neg() : this;
  }

  cmp(other: DecimalInput): -1 | 0 | 1 {
    const o = Decimal.parse(other).units;
    return this.units < o ? -1 : this.units > o ? 1 : 0;
  }

  eq(other: DecimalInput): boolean {
    return this.cmp(other) === 0;
  }
  lt(other: DecimalInput): boolean {
    return this.cmp(other) < 0;
  }
  lte(other: DecimalInput): boolean {
    return this.cmp(other) <= 0;
  }
  gt(other: DecimalInput): boolean {
    return this.cmp(other) > 0;
  }
  gte(other: DecimalInput): boolean {
    return this.cmp(other) >= 0;
  }

  isZero(): boolean {
    return this.units === 0n;
  }
  isNegative(): boolean {
    return this.units < 0n;
  }

  /** Redondea a `dp` decimales (mitad hacia fuera de cero). */
  round(dp: number): Decimal {
    if (!Number.isInteger(dp) || dp < 0 || dp > SCALE_DIGITS) {
      throw new DecimalError(`Decimales no válidos: ${dp}`);
    }
    const step = 10n ** BigInt(SCALE_DIGITS - dp);
    return new Decimal(divRound(this.units, step) * step);
  }

  /** Texto con exactamente `dp` decimales, p. ej. "12.50". Usa punto decimal. */
  toFixed(dp: number): string {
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
  toString(): string {
    const negative = this.units < 0n;
    const abs = negative ? -this.units : this.units;
    const intPart = abs / SCALE;
    const frac = (abs % SCALE).toString().padStart(SCALE_DIGITS, '0').replace(/0+$/, '');
    return `${negative ? '-' : ''}${intPart}${frac ? '.' + frac : ''}`;
  }

  /** Solo para gráficos/visualización. Nunca usar el resultado en cálculos financieros. */
  toNumber(): number {
    return Number(this.toString());
  }

  toJSON(): string {
    return this.toString();
  }

  static sum(values: readonly Decimal[]): Decimal {
    let total = 0n;
    for (const v of values) total += v.units;
    return new Decimal(total);
  }
}
