import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, Metrics } from '../src/server/observability.ts';
import { appEnvFromEnv, assertEnvironmentConfig } from '../src/server/environment.ts';

test('S7 logs: redact oculta secretos y credenciales en URLs', () => {
  const out = redact({
    password: 'x', token: 'y', nested: { apiKey: 'z' },
    url: 'postgresql://user:secreto@host:5432/db', stripe: 'sk_live_1234567890',
  }) as Record<string, unknown>;
  assert.equal(out.password, '***');
  assert.equal(out.token, '***');
  assert.equal((out.nested as Record<string, unknown>).apiKey, '***');
  assert.match(String(out.url), /user:\*\*\*@/);
  assert.doesNotMatch(JSON.stringify(out), /secreto|sk_live_123/);
});

test('S7 métricas: percentiles y conteo por estado', () => {
  const m = new Metrics();
  for (let i = 1; i <= 100; i++) m.record('GET', i > 95 ? 500 : 200, i);
  const snap = m.snapshot() as { httpLatencyMs: { p50: number; p95: number; p99: number }; requests: Record<string, number> };
  assert.ok(snap.httpLatencyMs.p50 >= 49 && snap.httpLatencyMs.p50 <= 52);
  assert.ok(snap.httpLatencyMs.p95 >= 94);
  assert.equal(snap.requests['GET 500'], 5);
});

test('S7 entornos: staging/production exigen PostgreSQL y HTTPS', () => {
  assert.equal(appEnvFromEnv({}), 'development');
  assert.equal(appEnvFromEnv({ NODE_ENV: 'production' }), 'production');
  assert.throws(() => assertEnvironmentConfig({ APP_ENV: 'production' }), /BRANDIUM_DB=postgres/);
  assert.throws(() => assertEnvironmentConfig({
    APP_ENV: 'staging', BRANDIUM_DB: 'postgres', APP_BASE_URL: 'http://staging.example.com',
  }), /https/);
  assert.equal(assertEnvironmentConfig({
    APP_ENV: 'production', BRANDIUM_DB: 'postgres', APP_BASE_URL: 'https://brandium.example.com',
  }), 'production');
});
