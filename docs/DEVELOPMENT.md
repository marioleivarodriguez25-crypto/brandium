# Guía de desarrollo

## Requisitos
Node ≥ 22.13 (probado con 22.23). El servidor no tiene dependencias de ejecución. Para desarrollo se necesitan
`typescript`, `@types/node` y `esbuild` (demo), declarados en `devDependencies`:

```bash
npm install
```

> **`package-lock.json` aún no está en el repositorio** (la sesión donde se preparó S0 no tenía red para instalar). La CI
> usa `npm ci`, que exige ese archivo, así que hasta versionarlo la CI fallará. Dos formas de generarlo:
> 1. En tu máquina: `npm install` y versiona `package-lock.json`.
> 2. En GitHub: Actions → «Generar package-lock» → Run workflow; descarga el artefacto `package-lock` y versiónalo.
>
> Después, comprueba en limpio con `rm -rf node_modules && npm ci && npm run ci`.

## Comandos

| Comando | Qué hace |
|---|---|
| `npm start` | Compila `web/shared` y arranca en http://127.0.0.1:3000 (BD en `data/brandium.db`) |
| `npm run dev` | Servidor con recarga (`--watch`) |
| `npm test` | Suite completa (186 pruebas con `node --test`) |
| `npm run typecheck` | Comprobación de tipos |
| `npm run build` | Genera `web/shared` (sobrescribe los archivos versionados) |
| `npm run check:generated` | Comprueba que `web/shared` está al día sin modificarlo |
| `npm run scan:secrets` | Escaneo básico de secretos sobre archivos versionados |
| `npm run demo:build` | Construye la demo en `demo/dist` (ignorada por Git) |
| `npm run ci` | typecheck + check:generated + pruebas + secretos (lo mismo que la CI, salvo build y demo) |

Variables de entorno del servidor: `PORT` (3000), `HOST` (127.0.0.1), `DB_PATH` (`:memory:` en pruebas).

## Flujo de trabajo con Git
- `main` está protegida (ver más abajo); se trabaja en ramas `feat/…` y se fusiona por *pull request* con la CI en verde.
- `pre-saas-original` es la etiqueta con el proyecto exactamente como estaba antes de S0.
- Commits pequeños y descriptivos, un tema por commit.
- Si cambias `src/shared`, ejecuta `npm run build` y versiona `web/shared`.

## Restricciones del código que conviene recordar
- TypeScript se ejecuta por eliminación de tipos: **no** usar *parameter properties*, `enum` ni `namespace`
  (`erasableSyntaxOnly`). Las importaciones de archivos locales llevan extensión `.ts`.
- Estilo de comillas de `web/shared`: depende de la versión de TypeScript; no es un cambio funcional.
- El frontend no tiene bundler: nada de `import` de paquetes npm en `web/`.
- CSP estricta: sin scripts ni estilos en línea.

## Demo
`demo/build.mjs` usa el `esbuild` instalado con `npm ci`. Si lo tienes en otra ruta, define `ESBUILD_PATH`
(por ejemplo `ESBUILD_PATH=/ruta/esbuild/lib/main.js npm run demo:build`). Ver ADR-004.

## Protección de la rama principal
No se pudo aplicar en S0 (sin repositorio remoto ni GitHub conectado). Cuando exista el repositorio y la CI se haya
ejecutado una vez: `scripts/protect-main.sh <propietario>/<repositorio>` (exige PR, 1 aprobación y las tres comprobaciones
de la CI). Alternativa manual: Settings → Branches → Branch protection rules → `main`.

## Escaneos
- `scan-secrets.mjs`: patrones de claves privadas, AWS, Stripe, GitHub, Slack, Google, cadenas de conexión y asignaciones
  literales de secretos. Excepciones justificadas en el propio script (tests y demo, con contraseñas ficticias).
  Es un control básico; en S7 conviene añadir un escáner dedicado (gitleaks o similar).
- `dependabot.yml` y `dependency-review-action`: avisos de dependencias nuevas con vulnerabilidades.
