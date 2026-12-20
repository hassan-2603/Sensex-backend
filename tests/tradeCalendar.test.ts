import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Decimal } from '../src/utils/decimal.js';

// In-memory PostgreSQL-like store to test TradeCalendarService transactions, restarts, and historical preservation
const tradingDaysDb = new Map<string, Record<string, unknown>>();
const calendarDb = new Map<string, Record<string, unknown>>();
const dailyRecordDb = new Map<string, Record<string, unknown>>();
const capitalSnapDb = new Map<string, Record<string, unknown>>();

function createTxMock() {
  return {
    tradingDays: {
      upsert: vi.fn(async ({ where, create }: { where: { tradingDate: string }; create: Record<string, unknown> }) => {
        if (!tradingDaysDb.has(where.tradingDate)) {
          tradingDaysDb.set(where.tradingDate, { id: `td_${where.tradingDate}`, ...create });
        }
        return tradingDaysDb.get(where.tradingDate);
      }),
      findUnique: vi.fn(async ({ where }: { where: { tradingDate: string } }) => {
        const td = tradingDaysDb.get(where.tradingDate);
        if (!td) return null;
        return {
          ...td,
          capitalSnapshot: capitalSnapDb.get(where.tradingDate) ?? null,
          tradeCalendar: calendarDb.get(where.tradingDate) ?? null,
          dailyTradeRecord: dailyRecordDb.get(where.tradingDate) ?? null,
          signals: [],
        };
      }),
    },
    dailyCapitalSnapshot: {
      findUnique: vi.fn(async ({ where }: { where: { tradingDate: string } }) => capitalSnapDb.get(where.tradingDate) ?? null),
    },
    tradeCalendar: {
      findUnique: vi.fn(async ({ where }: { where: { tradingDate: string } }) => calendarDb.get(where.tradingDate) ?? null),
      findMany: vi.fn(async ({ where }: { where: { tradingDate: { startsWith: string } } }) =>
        Array.from(calendarDb.values())
          .filter((r) => String(r.tradingDate).startsWith(where.tradingDate.startsWith))
          .sort((a, b) => String(a.tradingDate).localeCompare(String(b.tradingDate)))
      ),
      upsert: vi.fn(async ({ where, create, update }: { where: { tradingDate: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const prev = calendarDb.get(where.tradingDate);
        const next = prev ? { ...prev, ...update } : { id: `cal_${where.tradingDate}`, ...create };
        calendarDb.set(where.tradingDate, next);
        return next;
      }),
    },
    dailyTradeRecord: {
      upsert: vi.fn(async ({ where, create, update }: { where: { tradingDate: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const prev = dailyRecordDb.get(where.tradingDate);
        const next = prev ? { ...prev, ...update } : { id: `rec_${where.tradingDate}`, ...create };
        dailyRecordDb.set(where.tradingDate, next);
        return next;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { tradingDate: string }; data: Record<string, unknown> }) => {
        const prev = dailyRecordDb.get(where.tradingDate);
        if (prev) dailyRecordDb.set(where.tradingDate, { ...prev, ...data });
        return { count: prev ? 1 : 0 };
      }),
    },
  };
}

vi.mock('../src/db/prisma.js', () => {
  const tx = createTxMock();
  return {
    prisma: {
      ...tx,
      $transaction: vi.fn(async (fn: (t: ReturnType<typeof createTxMock>) => Promise<unknown>) => fn(tx)),
    },
  };
});

import { TradeCalendarService } from '../src/services/calendar/tradeCalendarService.js';

describe('Trade Calendar & Historical Daily Record Tests', () => {
  beforeEach(() => {
    tradingDaysDb.clear();
    calendarDb.clear();
    dailyRecordDb.clear();
    capitalSnapDb.clear();
  });

  it('records profitable day with accurate net P&L, charges, and returns on allocated/starting capital', async () => {
    const svc = new TradeCalendarService();
    const date = '2026-12-01';
    tradingDaysDb.set(date, { id: 'td_1', tradingDate: date, dayOpenSynthetic: '84000', ceTrigger: '84420', peTrigger: '83580' });
    capitalSnapDb.set(date, {
      tradingDate: date,
      startingCapital: '500000',
      availableFunds: '500000',
      allocatedCapital: '100000',
      actualCapitalUsed: '30000',
      remainingCapital: '70000',
      allocationMode: 'FIXED_LOTS',
      capitalPercentage: '20',
    });

    await svc.recordEntryExecution({
      tradingDate: date,
      tradingDayId: 'td_1',
      signalDetails: { candleCloseSynthetic: '84450', detectedAt: '2026-12-01T04:00:00Z' },
      contractDetails: { tradingSymbol: 'SENSEX26D0584400CE', strike: 84400, expiry: '2026-12-05' },
      signalDirection: 'CE',
      orderId: 'ord_1',
      brokerOrderId: 'ZEBU_1',
      requestedLots: 5,
      requestedQuantity: 100,
      filledLots: 5,
      filledQuantity: 100,
      entryPremium: new Decimal('300'),
      averageEntryPrice: new Decimal('300'),
      entryTimestamp: new Date('2026-12-01T04:01:00Z'),
      initialStopLoss: new Decimal('150'),
      breakevenPrice: new Decimal('390'),
    });

    // While open, trade must be PARTIAL_OR_UNRESOLVED (never classified as PROFIT or LOSS yet)
    let detail = await svc.getDayDetail(date);
    expect(detail?.summary.finalTradeStatus).toBe('PARTIAL_OR_UNRESOLVED');

    // Close with profit (entry ₹300 -> exit ₹450, qty 100 => gross ₹15,000)
    await svc.recordTradeClosed({
      tradingDate: date,
      tradingDayId: 'td_1',
      signalDirection: 'CE',
      quantity: 100,
      entryPrice: new Decimal('300'),
      exitPrice: new Decimal('450'),
      exitTimestamp: new Date('2026-12-01T09:45:00Z'),
      exitReason: 'TIME_EXIT_15_15',
      finalStopLoss: new Decimal('300'),
    });

    detail = await svc.getDayDetail(date);
    expect(detail?.summary.finalTradeStatus).toBe('PROFIT');
    expect(detail?.financialResults.grossPnl).toBe('15000.00');
    expect(Number(detail?.financialResults.totalCharges)).toBeGreaterThan(0);
    expect(Number(detail?.financialResults.netRealizedPnl)).toBeLessThan(15000);
    expect(Number(detail?.financialResults.returnOnAllocatedPct)).toBeGreaterThan(14);
    expect(Number(detail?.financialResults.returnOnStartingPct)).toBeGreaterThan(2.8);
  });

  it('records losing day, no-signal day, insufficient-capital day, and rejected-order day distinctly', async () => {
    const svc = new TradeCalendarService();

    // Losing day
    tradingDaysDb.set('2026-12-02', { id: 'td_2', tradingDate: '2026-12-02' });
    await svc.recordTradeClosed({
      tradingDate: '2026-12-02',
      tradingDayId: 'td_2',
      signalDirection: 'PE',
      quantity: 20,
      entryPrice: new Decimal('300'),
      exitPrice: new Decimal('150'),
      exitTimestamp: new Date('2026-12-02T05:00:00Z'),
      exitReason: 'INITIAL_STOP_LOSS',
      finalStopLoss: new Decimal('150'),
    });

    // No-signal day
    await svc.recordNoTradeOrBlockedDay({
      tradingDate: '2026-12-03',
      strategyStatus: 'NO_TRADE_TODAY',
      tradeStatus: 'NO_TRADE',
      reason: 'No valid signal before 12:00 IST.',
    });

    // Insufficient capital day
    await svc.recordNoTradeOrBlockedDay({
      tradingDate: '2026-12-04',
      strategyStatus: 'DAILY_TRADE_LIMIT_REACHED',
      tradeStatus: 'BLOCKED',
      reason: 'TRADE BLOCKED: The configured number of lots exceeds the capital allocation limit.',
      signalDirection: 'CE',
    });

    // Rejected order day
    await svc.recordNoTradeOrBlockedDay({
      tradingDate: '2026-12-05',
      strategyStatus: 'DAILY_TRADE_LIMIT_REACHED',
      tradeStatus: 'BLOCKED',
      reason: 'Broker rejected order: Insufficient margin',
      signalDirection: 'PE',
    });

    // Simulate backend restart by creating a brand new service instance and navigating month
    const restartedSvc = new TradeCalendarService();
    const month = await restartedSvc.getMonthEntries('2026-12');
    expect(month.length).toBe(4);
    expect(month.find((m) => m.tradingDate === '2026-12-02')?.tradeStatus).toBe('LOSS');
    expect(month.find((m) => m.tradingDate === '2026-12-03')?.tradeStatus).toBe('NO_TRADE');
    expect(month.find((m) => m.tradingDate === '2026-12-04')?.tradeStatus).toBe('BLOCKED');
    expect(month.find((m) => m.tradingDate === '2026-12-05')?.tradeStatus).toBe('BLOCKED');

    // Attempt to overwrite completed LOSS day with NO_TRADE must be ignored (historical preservation)
    await restartedSvc.recordNoTradeOrBlockedDay({
      tradingDate: '2026-12-02',
      strategyStatus: 'NO_TRADE_TODAY',
      tradeStatus: 'NO_TRADE',
      reason: 'Should not overwrite completed trade',
    });
    const preserved = await restartedSvc.getDayDetail('2026-12-02');
    expect(preserved?.summary.finalTradeStatus).toBe('LOSS');
  });

  it('uses exact Zebu actual charges and grossPnlOverride for LIVE trades without local tax estimates', async () => {
    const svc = new TradeCalendarService();
    const date = '2026-12-18';
    tradingDaysDb.set(date, { id: 'td_live_18', tradingDate: date, dayOpenSynthetic: '83823.40', ceTrigger: '84242.52', peTrigger: '83404.28' });
    capitalSnapDb.set(date, {
      tradingDate: date,
      startingCapital: '100000000',
      availableFunds: '100000000',
      allocatedCapital: '10000000',
      actualCapitalUsed: '9995596',
      remainingCapital: '4404',
      allocationMode: 'FIXED_PREMIUM',
      capitalPercentage: '10',
    });

    await svc.recordTradeClosed({
      tradingDate: date,
      tradingDayId: 'td_live_18',
      signalDirection: 'PE',
      quantity: 16240,
      entryPrice: new Decimal('615.49'),
      exitPrice: new Decimal('303.71'),
      exitTimestamp: new Date('2026-12-18T06:16:36Z'),
      exitReason: 'INITIAL_STOP_LOSS',
      finalStopLoss: new Decimal('320.40'),
      isSimulated: false,
      grossPnlOverride: new Decimal('-5063265.00'),
      actualChargesTotal: new Decimal('52996.29'),
    });

    const detail = await svc.getDayDetail(date);
    expect(detail?.summary.finalTradeStatus).toBe('LOSS');
    expect(detail?.financialResults.grossPnl).toBe('-5063265.00');
    expect(detail?.financialResults.totalCharges).toBe('52996.29');
    expect(detail?.financialResults.netRealizedPnl).toBe('-5116261.29');
    expect(detail?.financialResults.exchangeCharges).toBe('0.00');
    expect(detail?.financialResults.taxes).toBe('0.00');
  });
});
