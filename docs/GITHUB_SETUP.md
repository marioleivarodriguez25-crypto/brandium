# Puesta en marcha en GitHub (pasos que debe ejecutar el propietario)

Estado al cerrar la preparación de S0: **no hay remoto, no hay `package-lock.json` y la CI nunca se ha ejecutado en
GitHub.** S0 no está cerrada hasta completar estos pasos y comprobar el resultado.

## 1. Generar y versionar `package-lock.json` (en tu ordenador, con Internet)

```bash
cd brandium
git checkout feat/s0-ci-docs
rm -rf node_modules
npm install
npm ci                      # comprueba que el lock se instala limpio
npm ls --depth=0            # debe mostrar typescript 6.0.3, @types/node 26.6.3, esbuild 0.28.2
npm run ci                  # typecheck + check:generated + 186 pruebas + secretos
npm run demo:build          # la demo se construye
npm audit --audit-level=high
git add package-lock.json
git commit -m "S0: package-lock.json"
```

No cambies las versiones de `package.json` para que `npm install` funcione; si falla, envíame el error.
Alternativa sin tu máquina: tras el paso 2, ejecuta en GitHub el workflow «Generar package-lock» y descarga el artefacto.

## 2. Crear el repositorio y subir lo autorizado

Crea un repositorio **vacío** (sin README ni .gitignore) en GitHub, por ejemplo `TU_USUARIO/brandium` (privado), y:

```bash
git remote add origin git@github.com:TU_USUARIO/brandium.git     # o la URL https
git push origin main                  # estado original, sin S0
git push origin pre-saas-original     # etiqueta de recuperación
git push origin feat/s0-ci-docs       # rama de S0
```

Sin `--force`. No se fusiona nada: la rama se revisa y se integra por Pull Request cuando lo autorices.

## 3. Ejecutar la CI

1. Abre un Pull Request `feat/s0-ci-docs` → `main`.
2. Comprueba que pasan los cuatro trabajos: *Typecheck, build y pruebas*, *La demo se construye*, *Dependencias y secretos* y
   *Revisión de dependencias nuevas*.
3. Si *Revisión de dependencias nuevas* falla por «Dependency review is not supported»: activa *Dependency graph*
   (Settings → Code security). En repositorios **privados** esta acción requiere GitHub Advanced Security; si no la tienes,
   no la incluyas entre las comprobaciones obligatorias y avísame para sustituirla.
4. Si `npm ci` falla por falta de lock, vuelve al paso 1.

## 4. Proteger `main` (después de que la CI haya pasado una vez)

```bash
DRY_RUN=1 scripts/protect-main.sh TU_USUARIO/brandium    # muestra la configuración sin aplicarla
scripts/protect-main.sh TU_USUARIO/brandium
```

Qué hace y consecuencias:
- Exige Pull Request y las tres comprobaciones (con la rama al día). **No se puede hacer push directo a `main`.**
- **0 aprobaciones obligatorias**: siendo el único desarrollador, GitHub no permite aprobar tu propio PR, así que exigir 1
  aprobación te dejaría sin poder fusionar nada. Cuando haya más personas, súbelo a 1.
- `enforce_admins=false`: tú, como administrador, puedes saltarte la protección si la CI estuviera rota. Es una vía de escape
  deliberada para no quedar bloqueado.
- Bloquea force-push y borrado de `main`.
- Si los nombres de las comprobaciones no existen todavía, GitHub exigirá comprobaciones que nunca llegan y los PR quedarán
  bloqueados: por eso se aplica solo tras una primera ejecución de la CI.

Manual (alternativa): Settings → Branches → Add rule → `main` → *Require a pull request before merging* (0 aprobaciones),
*Require status checks to pass* (las tres) → *Require branches to be up to date* → *Do not allow bypassing* **desmarcado**.
Con las *rulesets* nuevas de GitHub es equivalente.

## 5. Criterio de cierre de S0
`package-lock.json` versionado · `npm ci` verde en limpio · CI verde en GitHub · `main` protegida (o alternativa que apruebes)
· 186 pruebas y demo OK.
