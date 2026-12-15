/**
 * Shim de `stripe` para la demo en el navegador: el SDK real nunca se empaqueta.
 * La demo construye la facturación sin claves (UnconfiguredStripeClient), así que
 * este módulo no debería ejecutarse jamás; si algo lo intentara, falla explícito.
 */
export default class StripeShim {
  constructor() {
    throw new Error('Stripe no está disponible en la demo');
  }
}
