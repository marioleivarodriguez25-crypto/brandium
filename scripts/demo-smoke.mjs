// Humo de la demo construida: la importa como haría el navegador (window +
// fetch) y exige que la siembra termine y la API responda. Sin esto, CI solo
// comprobaba que el bundle se construye, y una demo que se queda en blanco
// al abrirla (p. ej. por leer `process` o por una respuesta simulada
// incompleta) pasaba en verde.
// Uso: node scripts/demo-smoke.mjs [directorio-demo]  (por defecto demo/dist)
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = resolve(process.argv[2] ?? 'demo/dist');
// En el navegador no hay NODE_ENV de producción ni log de peticiones de servidor.
process.env.NODE_ENV = 'development';
process.env.LOG_REQUESTS = '0';
globalThis.window = globalThis;
if (typeof globalThis.fetch !== 'function') throw new Error('demo-smoke: falta fetch global');
// Calentar fetch ANTES de importar el bundle: en Node 22 su inicialización
// interna es perezosa y el bundle sustituye el Buffer global por su shim de
// navegador, así que inicializarla después rompe (Buffer.alloc no existe).
await fetch('data:text/plain,ok');

const mod = await import(pathToFileURL(resolve(dir, 'server.js')).href);
await globalThis.__demoReady;

const status = await globalThis.fetch('/api/auth/status');
if (status.status !== 200) throw new Error(`demo-smoke: /api/auth/status devolvió ${status.status}`);

const login = await globalThis.fetch('/api/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: mod.DEMO_ACCOUNTS[0].email, password: mod.DEMO_PASSWORD }),
});
if (login.status !== 200) throw new Error(`demo-smoke: login de la cuenta demo devolvió ${login.status}`);

const dashboard = await globalThis.fetch('/api/dashboard');
if (dashboard.status !== 200) throw new Error(`demo-smoke: dashboard devolvió ${dashboard.status}`);

console.log('demo-smoke ok: siembra, estado, login y dashboard responden');
