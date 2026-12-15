// Prueba de carga local sin dependencias (equivalente mínimo a autocannon).
// Uso: node scripts/load-test.mjs [url] [peticiones] [concurrencia]
// Solo contra entornos locales/staging con datos sintéticos. Nunca producción.
const url = process.argv[2] ?? 'http://127.0.0.1:3000/api/health';
const total = Number(process.argv[3] ?? 500);
const concurrency = Number(process.argv[4] ?? 20);
if (/brandium\.(es|app|com)/.test(url) && !url.includes('127.0.0.1') && !url.includes('localhost')) {
  console.error('Abortado: no se ejecutan pruebas de carga contra producción.');
  process.exit(1);
}
const latencies = [];
let errors = 0, done = 0;
const started = Date.now();
async function worker() {
  while (done < total) {
    done++;
    const t0 = performance.now();
    try {
      const res = await fetch(url);
      await res.arrayBuffer();
      if (res.status >= 400) errors++;
    } catch { errors++; }
    latencies.push(performance.now() - t0);
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));
latencies.sort((a, b) => a - b);
const pct = (p) => Math.round(latencies[Math.min(latencies.length - 1, Math.floor(p / 100 * latencies.length))] * 10) / 10;
const secs = (Date.now() - started) / 1000;
console.log(JSON.stringify({
  url, requests: total, concurrency, errors,
  rps: Math.round(total / secs), p50Ms: pct(50), p95Ms: pct(95), p99Ms: pct(99),
}, null, 2));
