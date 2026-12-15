// Sustituto de BackupService para la demo: no hay fichero de base de datos que copiar ni restaurar.
export const MAX_RESTORE_BYTES = 1024;
export class BackupService {
  status() { return { schemaVersion: 3, restoreAvailable: false, downloadAvailable: false, pending: null }; }
  async createBackup(): Promise<never> { throw new Error('Las copias de seguridad no están disponibles en la demo'); }
  async stageRestore() { return { ok: false as const, status: 409 as const, error: 'No disponible en la demo' }; }
  cancelRestore() { return { ok: true as const, value: { cancelled: false } }; }
}
