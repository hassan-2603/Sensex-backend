import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Decimal } from '../src/utils/decimal.js';
import { SensexStrategyEngine } from '../src/services/strategy/sensexEngine.js';

const mockPositionsStore = new Map<string, any>();

vi.mock('../src/db/prisma.js', () => ({
  prisma: {
    positions: {
      findMany: vi.fn(async ({ where }: any) => {
        return Array.from(mockPositionsStore.values()).filter((p) => {
          if (where?.isOpen !== undefined && p.isOpen !== where.isOpen) return false;
          if (where?.token !== undefined && p.token !== where.token) return false;
          if (where?.tradingDate !== undefined && p.tradingDate !== where.tradingDate) return false;
          if (where?.id?.not !== undefined && p.id === where.id.not) return false;
          return true;
        });
      }),
      findUnique: vi.fn(async ({ where }: any) => mockPositionsStore.get(where.id) ?? null),
      update: vi.fn(async ({ where, data }: any) => {
        const cur = mockPositionsStore.get(where.id);
        const updated = { ...cur, ...data };
        mockPositionsStore.set(where.id, updated);
        return updated;
      }),
    },
    tradingSignals: {
      findFirst: vi.fn(async () => ({
        id: 'sig_1',
        tradingDate: '2026-12-16',
        accepted: true,
        calculatedAtmStrike: 84400, // ATM strike = 84400 (leg_atm); OTM = 84300 (leg_otm)
      })),
    },
    strategyConfigurations: {
      findUnique: vi.fn(async () => ({
        strategyId: 'SENSEX_MOMENTUM_V1',
        productType: 'M',
        marketableLimitBufferPct: '2.0000',
        executionOrderPolicy: 'MARKETABLE_LIMIT_WITH_MARKET_FALLBACK',
        tradingMode: 'LIVE_AUTO',
        parityStrikePolicy: 'FIXED_0915_ATM',
      })),
    },
    strategyState: {
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({})),
      findUnique: vi.fn(async () => ({ activePositionId: 'leg_atm' })),
    },
    orders: {
      findMany: vi.fn(async () => []),
    },
    $transaction: vi.fn(async (ops: any[]) => Promise.all(ops)),
  },
}));

vi.mock('../src/services/audit/auditLogger.js', () => ({
  auditLogger: {
    log: vi.fn(async () => {}),
    recordRiskEvent: vi.fn(async () => {}),
  },
}));

function makeEngine() {
  const modifyCalls: Array<{ symbol: string; breakevenPrice: string }> = [];

  const mockMarketData = {
    on: vi.fn(),
    instrumentMaster: { getCachedContracts: () => [] },
    addActivePositionToken: vi.fn(),
    removeActivePositionToken: vi.fn(),
    zebuWs: { subscribe: vi.fn() },
  } as any;

  const mockOrderEngine = {
    modifyBrokerStopLossToBreakeven: vi.fn(async (p: any) => {
      modifyCalls.push({ symbol: p.contract.tradingSymbol, breakevenPrice: p.breakevenPrice.toFixed(2) });
      return { modifiedCount: 1, failedCount: 0 };
    }),
    cancelPendingBrokerBuyOrders: vi.fn(async () => ({ cancelledBuyCount: 0 })),
  } as any;

  const mockReconciliation = {
    setOnPositionSynced: vi.fn(),
    setOnPositionClosedByBrokerSl: vi.fn(),
  } as any;

  const mockCalendar = {
    recordBreakevenActivated: vi.fn(async () => {}),
  } as any;

  const engine = new SensexStrategyEngine(
    {} as any,
    mockMarketData,
    mockOrderEngine,
    mockReconciliation,
    {} as any,
    mockCalendar
  );

  vi.spyOn(engine as any, 'emitStateSnapshot').mockResolvedValue(undefined);
  const closeSpy = vi.spyOn(engine, 'closePosition').mockImplementation(async (posId: string) => {
    const cur = mockPositionsStore.get(posId);
    if (cur) mockPositionsStore.set(posId, { ...cur, isOpen: false, openQuantity: 0 });
    return true;
  });

  return { engine, modifyCalls, closeSpy };
}

function seedTwoLegs(beActivated = false) {
  mockPositionsStore.clear();
  mockPositionsStore.set('leg_atm', {
    id: 'leg_atm',
    tradingDate: '2026-12-16',
    tradingMode: 'LIVE_AUTO',
    exchange: 'BFO',
    token: 'TOK_ATM',
    tradingSymbol: 'SENSEX26D1784400PE',
    optionType: 'PE',
    strike: 84400, // ATM
    expiry: '2026-12-17',
    lotSize: 20,
    lots: 50,
    openQuantity: 1000,
    averageEntryPrice: '500.0000',
    initialStopLoss: '250.0000',
    activeStopLoss: beActivated ? '500.0000' : '250.0000',
    breakevenTriggerPrice: '650.0000',
    breakevenActivated: beActivated,
    isOpen: true,
  });
  mockPositionsStore.set('leg_otm', {
    id: 'leg_otm',
    tradingDate: '2026-12-16',
    tradingMode: 'LIVE_AUTO',
    exchange: 'BFO',
    token: 'TOK_OTM',
    tradingSymbol: 'SENSEX26D1784300PE',
    optionType: 'PE',
    strike: 84300, // OTM
    expiry: '2026-12-17',
    lotSize: 20,
    lots: 60,
    openQuantity: 1200,
    averageEntryPrice: '400.0000',
    initialStopLoss: '200.0000',
    activeStopLoss: beActivated ? '400.0000' : '200.0000',
    breakevenTriggerPrice: '520.0000',
    breakevenActivated: beActivated,
    isOpen: true,
  });
}

describe('ATM-Leader Multi-Strike Stop-Loss & Breakeven Rules (Final Specification)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ATM hits +30% Breakeven FIRST -> BOTH ATM and OTM move to their own respective breakeven SL & update MYNT', async () => {
    seedTwoLegs(false);
    const { engine, modifyCalls, closeSpy } = makeEngine();

    await engine.onActivePositionOptionTick({
      exchange: 'BFO',
      token: 'TOK_ATM',
      tradingSymbol: 'SENSEX26D1784400PE',
      strike: 84400,
      expiry: '2026-12-17',
      optionType: 'PE',
      ltp: new Decimal('650.00'), // +30% on ATM
      timestamp: new Date(),
    });

    const atm = mockPositionsStore.get('leg_atm');
    const otm = mockPositionsStore.get('leg_otm');

    expect(atm.breakevenActivated).toBe(true);
    expect(atm.activeStopLoss).toBe('500.0000');
    expect(otm.breakevenActivated).toBe(true);
    expect(otm.activeStopLoss).toBe('400.0000');
    expect(modifyCalls).toHaveLength(2);
    expect(modifyCalls).toContainEqual({ symbol: 'SENSEX26D1784400PE', breakevenPrice: '500.00' });
    expect(modifyCalls).toContainEqual({ symbol: 'SENSEX26D1784300PE', breakevenPrice: '400.00' });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('OTM hits +30% Breakeven FIRST -> ONLY OTM moves to breakeven; ATM stays untouched on Initial SL', async () => {
    seedTwoLegs(false);
    const { engine, modifyCalls, closeSpy } = makeEngine();

    await engine.onActivePositionOptionTick({
      exchange: 'BFO',
      token: 'TOK_OTM',
      tradingSymbol: 'SENSEX26D1784300PE',
      strike: 84300,
      expiry: '2026-12-17',
      optionType: 'PE',
      ltp: new Decimal('520.00'), // +30% on OTM
      timestamp: new Date(),
    });

    const atm = mockPositionsStore.get('leg_atm');
    const otm = mockPositionsStore.get('leg_otm');

    expect(otm.breakevenActivated).toBe(true);
    expect(otm.activeStopLoss).toBe('400.0000');
    expect(atm.breakevenActivated).toBe(false); // ATM UNAFFECTED!
    expect(atm.activeStopLoss).toBe('250.0000'); // ATM stays on Initial SL!
    expect(modifyCalls).toEqual([{ symbol: 'SENSEX26D1784300PE', breakevenPrice: '400.00' }]);
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('ATM hits Initial SL (-50%) FIRST -> BOTH ATM and OTM exit immediately', async () => {
    seedTwoLegs(false);
    const { engine, closeSpy } = makeEngine();

    await engine.onActivePositionOptionTick({
      exchange: 'BFO',
      token: 'TOK_ATM',
      tradingSymbol: 'SENSEX26D1784400PE',
      strike: 84400,
      expiry: '2026-12-17',
      optionType: 'PE',
      ltp: new Decimal('250.00'), // -50% on ATM
      timestamp: new Date(),
    });

    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(closeSpy).toHaveBeenNthCalledWith(1, 'leg_atm', 'INITIAL_STOP_LOSS', expect.any(Decimal));
    expect(closeSpy).toHaveBeenNthCalledWith(2, 'leg_otm', 'INITIAL_STOP_LOSS');
  });

  it('OTM hits Initial SL (-50%) FIRST -> ONLY OTM exits; ATM stays open & unaffected', async () => {
    seedTwoLegs(false);
    const { engine, closeSpy } = makeEngine();

    await engine.onActivePositionOptionTick({
      exchange: 'BFO',
      token: 'TOK_OTM',
      tradingSymbol: 'SENSEX26D1784300PE',
      strike: 84300,
      expiry: '2026-12-17',
      optionType: 'PE',
      ltp: new Decimal('200.00'), // -50% on OTM
      timestamp: new Date(),
    });

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledWith('leg_otm', 'INITIAL_STOP_LOSS', expect.any(Decimal));
    expect(mockPositionsStore.get('leg_atm').isOpen).toBe(true);
  });

  it('ATM hits Breakeven SL FIRST -> BOTH ATM and OTM exit immediately', async () => {
    seedTwoLegs(true);
    const { engine, closeSpy } = makeEngine();

    await engine.onActivePositionOptionTick({
      exchange: 'BFO',
      token: 'TOK_ATM',
      tradingSymbol: 'SENSEX26D1784400PE',
      strike: 84400,
      expiry: '2026-12-17',
      optionType: 'PE',
      ltp: new Decimal('500.00'), // Breakeven SL on ATM
      timestamp: new Date(),
    });

    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(closeSpy).toHaveBeenNthCalledWith(1, 'leg_atm', 'BREAKEVEN_STOP_LOSS', expect.any(Decimal));
    expect(closeSpy).toHaveBeenNthCalledWith(2, 'leg_otm', 'BREAKEVEN_STOP_LOSS');
  });

  it('OTM hits Breakeven SL FIRST -> ONLY OTM exits; ATM stays open & unaffected', async () => {
    seedTwoLegs(true);
    const { engine, closeSpy } = makeEngine();

    await engine.onActivePositionOptionTick({
      exchange: 'BFO',
      token: 'TOK_OTM',
      tradingSymbol: 'SENSEX26D1784300PE',
      strike: 84300,
      expiry: '2026-12-17',
      optionType: 'PE',
      ltp: new Decimal('400.00'), // Breakeven SL on OTM
      timestamp: new Date(),
    });

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledWith('leg_otm', 'BREAKEVEN_STOP_LOSS', expect.any(Decimal));
    expect(mockPositionsStore.get('leg_atm').isOpen).toBe(true);
  });
});
