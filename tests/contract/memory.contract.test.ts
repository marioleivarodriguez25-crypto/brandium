import { MemoryRepository } from '../../demo/memoryRepository.ts';
import { defineContract } from './battery.ts';

defineContract('MemoryRepository', async () => {
  const repo = new MemoryRepository();
  return { repo, cleanup: async () => { await repo.close(); } };
}, { caps: { serialTx: false } });
