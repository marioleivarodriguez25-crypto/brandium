// Construye la demo en ./dist: servidor empaquetado + interfaz real (con rutas relativas) + página.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// esbuild es una devDependency del proyecto (npm ci). ESBUILD_PATH permite apuntar a otra instalacion.
const { build } = await import(process.env.ESBUILD_PATH ?? 'esbuild');

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const out = resolve(process.argv[2] ?? join(here, 'dist'));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const sh = (n) => join(here, 'shims', n);
const redirect = {
  name: 'demo-redirect',
  setup(b) {
    b.onResolve({ filter: /^node:/ }, (a) => {
      const map = { 'node:http': 'http.ts', 'node:fs/promises': 'fsPromises.ts', 'node:path': 'path.ts', 'node:crypto': 'crypto.ts', 'node:async_hooks': 'asyncHooks.ts', 'node:zlib': 'zlib.ts' };
      return { path: sh(map[a.path] ?? 'empty.ts') };
    });
    b.onResolve({ filter: /backupService\.ts$/ }, () => ({ path: join(here, 'demoBackup.ts') }));
    // El SDK de Stripe es de servidor: en la demo la facturación va sin claves y
    // nunca se construye el cliente real; el shim evita empaquetar el SDK.
    b.onResolve({ filter: /^stripe$/ }, () => ({ path: sh('stripe.ts') }));
    // Argon2id es nativo: en la demo se sustituye por un shim (la demo inyecta su propio hash).
    b.onResolve({ filter: /^argon2$/ }, () => ({ path: sh('argon2.ts') }));
  },
};
await build({ entryPoints: [join(here, 'entry.ts')], bundle: true, format: 'esm', target: 'es2022', minify: true, outfile: join(out, 'server.js'), plugins: [redirect], legalComments: 'none' });

// Interfaz real, con los imports absolutos (/shared/...) convertidos en relativos.
cpSync(join(root, 'web', 'shared'), join(out, 'shared'), { recursive: true });
cpSync(join(root, 'web', 'fonts'), join(out, 'fonts'), { recursive: true });
for (const asset of ['logo.png', 'favicon.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'manifest.json']) {
  cpSync(join(root, 'web', asset), join(out, asset));
}
const walk = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));
for (const f of walk(join(root, 'web', 'js'))) {
  const rel = relative(join(root, 'web'), f);
  const depth = rel.split('/').length - 1;
  const text = readFileSync(f, 'utf8')
    .replaceAll("'/shared/", `'${'../'.repeat(depth)}shared/`)
    .replaceAll("'/logo.png'", `'${'../'.repeat(depth - 1)}logo.png'`);
  mkdirSync(dirname(join(out, rel)), { recursive: true });
  writeFileSync(join(out, rel), text);
}
console.log('bundle', (statSync(join(out, 'server.js')).size / 1024).toFixed(0), 'KB');

// Página: estilos de la aplicación incrustados + marcado + arranque.
const css = readFileSync(join(root, 'web', 'styles.css'), 'utf8').replaceAll('url("/fonts/', 'url("fonts/').replaceAll("url('/fonts/", "url('fonts/");
const indexHtml = readFileSync(join(root, 'web', 'index.html'), 'utf8');
const body = indexHtml.slice(indexHtml.indexOf('<body>') + 6, indexHtml.indexOf('</body>')).replace(/<script[^>]*><\/script>/g, '').replace(/<noscript>.*<\/noscript>/s, '');
writeFileSync(join(out, 'page.html'), `<title>Brandium Demo</title>
<style>
:root{color-scheme:dark}
${css}
.demo-bar{position:fixed;left:0;right:0;bottom:0;z-index:9999;background:#F4B942;color:#101820;font:600 12px Inter,system-ui,sans-serif;padding:6px 12px;display:flex;gap:12px;justify-content:center;align-items:center;flex-wrap:wrap;text-align:center}
.demo-bar button{font:inherit;background:#101820;color:#F4B942;border:0;border-radius:6px;padding:3px 10px;cursor:pointer}
.demo-accounts{display:flex;flex-direction:column;gap:8px;margin-top:6px;padding-top:14px;border-top:1px solid var(--border)}
.demo-accounts h2{font-size:13px;margin:0;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;font-weight:600}
.demo-account{display:flex;justify-content:space-between;align-items:center;gap:12px;text-align:left;width:100%}
.demo-account>span:last-child{white-space:nowrap}
.demo-account small{display:block;color:var(--muted);font-weight:400}
body{padding-bottom:34px}
</style>
${body}
<script type="module" src="demo-boot.js"></script>
`);
cpSync(join(here, 'demo-boot.js'), join(out, 'demo-boot.js'));
console.log('page ok');
