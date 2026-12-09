// En el navegador "createServer" solo guarda el manejador: la demo lo invoca directamente.
export const createServer = (handler: unknown) => ({ __handler: handler });
export type IncomingMessage = unknown;
export type ServerResponse = unknown;
export type Server = unknown;
