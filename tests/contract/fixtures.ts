import { randomUUID } from 'node:crypto';
import type { FinanceEntry, Ingredient, InventoryMovement, PriceHistoryEntry, Purchase, Recipe, Supplier } from '../../src/shared/types.ts';
import type { AuthTokenRecord, SessionRecord, UserRecord } from '../../src/shared/accounts.ts';

const T0 = '2026-03-01T10:00:00.000Z';
export const uuid = (): string => randomUUID();

export const ingredient = (o: Partial<Ingredient> = {}): Ingredient => ({
  id: uuid(), name: `Harina ${uuid().slice(0, 6)}`, category: 'Secos', supplier: null, supplierId: null,
  purchasePrice: '12.50', purchaseQuantity: '25', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0',
  priceUpdatedAt: T0, stockBase: '0', minStockBase: '0', isDemo: false, createdAt: T0, updatedAt: T0, ...o,
});

export const supplier = (o: Partial<Supplier> = {}): Supplier => ({
  id: uuid(), name: `Proveedor ${uuid().slice(0, 6)}`, taxId: null, contactName: null, phone: null, email: null, address: null,
  notes: '', active: true, directoryEntryId: null, createdAt: T0, updatedAt: T0, ...o,
});

export const recipe = (lines: Recipe['lines'] = [], o: Partial<Recipe> = {}): Recipe => ({
  id: uuid(), name: `Receta ${uuid().slice(0, 6)}`, description: '', category: 'Principal', servings: 4, vatRatePct: '10',
  sellingPriceGross: '12.00', targetFoodCostPct: '30', lines, isDemo: false, createdAt: T0, updatedAt: T0, ...o,
});

export const history = (ingredientId: string, o: Partial<PriceHistoryEntry> = {}): PriceHistoryEntry => ({
  id: uuid(), ingredientId, purchasePrice: '12.50', purchaseQuantity: '25', purchaseUnit: 'kg', wastePct: '0', consumptionUnit: 'g',
  recordedAt: T0, source: 'manual', purchaseId: null, ...o,
});

export const movement = (ingredientId: string, o: Partial<InventoryMovement> = {}): InventoryMovement => ({
  id: uuid(), ingredientId, type: 'adjustment', quantityBase: '1000', quantity: '1', unit: 'kg', stockBeforeBase: '0', stockAfterBase: '1000',
  reason: null, purchaseId: null, idempotencyKey: null, negativeAuthorized: false, negativeReason: null, actor: null, createdAt: T0, ...o,
});

export const purchase = (supplierId: string, ingredientId: string, o: Partial<Purchase> = {}): Purchase => ({
  id: uuid(), supplierId, date: '2026-03-01', documentNumber: null, notes: '',
  lines: [{ ingredientId, quantity: '10', unit: 'kg', unitPrice: '2.50', discountPct: '0', vatPct: '10' }],
  status: 'pending', receivedAt: null, voidedAt: null, voidReason: null, idempotencyKey: null, createdAt: T0, updatedAt: T0, ...o,
});

export const finance = (o: Partial<FinanceEntry> = {}): FinanceEntry => ({
  id: uuid(), kind: 'expense', date: '2026-03-01', category: 'Alquiler', description: 'Local', net: '1000.00', vatPct: '21',
  paymentMethod: 'transfer', notes: '', createdAt: T0, updatedAt: T0, ...o,
});

export const user = (o: Partial<UserRecord> = {}): UserRecord => ({
  id: uuid(), email: `u${uuid().slice(0, 8)}@example.com`, name: 'Usuario', role: 'owner', passwordHash: 'scrypt$x', active: true, emailVerifiedAt: T0,
  createdAt: T0, updatedAt: T0, lastLoginAt: null, ...o,
});

export const session = (userId: string, o: Partial<SessionRecord> = {}): SessionRecord => ({
  id: uuid().replace(/-/g, '') + uuid().replace(/-/g, ''), userId, createdAt: T0, expiresAt: '2026-04-01T10:00:00.000Z', lastSeenAt: T0, ...o,
});

export const authToken = (userId: string, o: Partial<AuthTokenRecord> = {}): AuthTokenRecord => ({
  id: uuid(), userId, purpose: 'verify_email', tokenHash: uuid().replace(/-/g, '') + uuid().replace(/-/g, ''),
  expiresAt: '2026-03-02T10:00:00.000Z', usedAt: null, createdAt: T0, ...o,
});
