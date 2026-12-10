import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteRepository } from '../../src/data/sqlite.ts';
import { defineContract, type Harness } from './battery.ts';

defineContract('SqliteRepository', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-contract-'));
  const file = join(dir, 'c.db');
  const h: Harness = {
    repo: new SqliteRepository(file),
    reopen: async () => { await h.repo.close(); return new SqliteRepository(file); },
    cleanup: async () => { await h.repo.close(); rmSync(dir, { recursive: true, force: true }); },
  };
  return h;
}, { caps: { durable: true } });
