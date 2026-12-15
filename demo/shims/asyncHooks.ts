/**
 * AsyncLocalStorage mínimo para la demo en el navegador (S2).
 * La demo es de un solo usuario y las peticiones se atienden en la misma pestaña;
 * este shim guarda el contexto activo y lo restaura al salir. En el servidor real
 * se usa el AsyncLocalStorage de Node, que aísla peticiones concurrentes de verdad.
 */
export class AsyncLocalStorage<T> {
  private store: T | undefined;

  getStore(): T | undefined {
    return this.store;
  }

  run<R>(store: T, fn: () => R): R {
    const prev = this.store;
    this.store = store;
    try {
      const result = fn();
      if (result instanceof Promise) {
        return result.finally(() => { this.store = prev; }) as R;
      }
      this.store = prev;
      return result;
    } catch (err) {
      this.store = prev;
      throw err;
    }
  }

  enterWith(store: T): void {
    this.store = store;
  }

  disable(): void {
    this.store = undefined;
  }
}
