# Decisiones técnicas (ADR)

Formato: contexto → decisión → consecuencias. Las decisiones SaaS de la auditoría (PostgreSQL, RLS, Fastify, Stripe…)
**no** están tomadas aquí: se registrarán en la fase que las implemente.

## ADR-001 · Servidor sin dependencias de ejecución (heredada)
**Contexto:** el entorno original no permitía instalar paquetes. **Decisión:** `node:http`, `node:sqlite`, TypeScript por
*type-stripping*. **Consecuencias:** arranque simple y superficie de dependencias mínima; `node:sqlite` es experimental.
Se mantiene en S0 y se revisará con PostgreSQL (S1) y Fastify (S5).

## ADR-002 · Rama `main` y copia original recuperable (S0)
**Decisión:** el proyecto no estaba bajo Git. Se hizo una copia `backups/brandium-original-2026-12-09.tar.gz` (fuera del
repositorio) y un primer commit idéntico al original en `main`, con la etiqueta `pre-saas-original`. S0 se desarrolla en
`feat/s0-ci-docs`. **Consecuencia:** se puede volver al estado original con `git checkout pre-saas-original`.

## ADR-003 · `web/shared` generado pero versionado (S0)
**Contexto:** el frontend importa JS compilado de `src/shared`; `npm start` lo regenera. **Decisión:** mantenerlo versionado
(no se elimina nada) y añadir `check:generated`, que compara ignorando comillas porque TypeScript 6 emite comillas dobles y
los archivos originales usan simples. **Consecuencias:** `npm run build` con TS 6 produce un diff solo de comillas.
Pendiente (S5): empaquetar el frontend con esbuild y dejar de versionar el generado.

## ADR-004 · Demo: esbuild como dependencia normal (S0, revisada)
**Contexto:** `demo/build.mjs` importaba esbuild desde `/opt/npm-tools/...`, una ruta del entorno de desarrollo original.
Primero se enlazó esa ruta desde la CI; después se sustituyó por `await import(process.env.ESBUILD_PATH ?? 'esbuild')`.
**Decisión:** esbuild se resuelve como paquete npm (devDependency) y `ESBUILD_PATH` permite otra ubicación.
**Consecuencias:** el único cambio en `demo/` es esa línea de herramientas de construcción; el resultado del build es
byte a byte idéntico al original (comprobado con `diff -r`). La CI ya no depende de rutas de la máquina.

## ADR-005 · Dependencias de desarrollo con versión exacta (S0)
**Decisión:** `typescript 6.0.3`, `@types/node 26.6.3`, `esbuild 0.28.2`, las versiones con las que se verificó el proyecto.
Nota: `@types/node` 26 describe una versión de Node más nueva que la mínima soportada (22.13); es lo que se ha verificado.
**Pendiente:** generar y versionar `package-lock.json` (la CI usa `npm ci`, que lo exige).

## ADR-006 · Escaneo de secretos propio y mínimo (S0)
**Decisión:** script sin dependencias que revisa `git ls-files`, más Dependabot y *dependency review*. **Consecuencias:** no
detecta secretos en el historial ni formatos no cubiertos; se sustituirá o complementará con un escáner dedicado en S7.

## ADR-007 · No hay reorganización en monorepo ni extracción de paquetes (S0)
Ninguna extracción es imprescindible para CI y documentación. Se pospone a las fases siguientes según la auditoría.
