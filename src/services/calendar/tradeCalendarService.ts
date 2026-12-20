import { CalendarTradeStatus, ExitReason, OptionType, Prisma, StrategyStatus } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { Decimal } from '../../utils/decimal.js';
import { getIstDateString } from '../../utils/time.js';
import { estimateRoundTripDetailedCharges } from '../capital/capitalAllocationEngine.js';

export interface CalendarDayDetail {
  tradingDate: string;
  summary: {
    numberOfTrades: number;
    totalLotsTraded: number;
    capitalAllocated: string | null;
    actualCapitalUsed: string | null;
    grossPnl: string;
    totalCharges: string;
    netPnl: string;
    finalTradeStatus: CalendarTradeStatus;
    noTradeReason: string | null;
  };
  accountInfo: {
    tradingDate: string;
    startingCapital: string | null;
    availableFundsAtStart: string | null;
    allocationMode: string | null;
    capitalPercentage: string | null;
    allocatedCapital: string | null;
    actualFundsCommitted: string | null;
    remainingUnallocatedCapital: string | null;
  };
  strategyInfo: {
    strategyName: string;
    dayOpenReference: string | null;
    ceTrigger: string | null;
    peTrigger: string | null;
    signalTime: string | null;
    signalDirection: OptionType | null;
    signalCandleClose: string | null;
    selectedAtmStrike: number | null;
    selectedExpiry: string | null;
    selectedContract: string | null;
  };
  executionInfo: {
    orderId: string | null;
    brokerOrderId: string | null;
    requestedLots: number;
    requestedQuantity: number;
    filledLots: number;
    filledQuantity: number;
    entryPremium: string | null;
    averageEntryPrice: string | null;
    entryTimestamp: string | null;
    actualExecutionCharges: string | null;
  };
  riskManagement: {
    initialStopLoss: string | null;
    breakevenPrice: string | null;
    breakevenTimestamp: string | null;
    finalStopLoss: string | null;
    exitTimestamp: string | null;
    exitPremium: string | null;
    exitReason: ExitReason | null;
  };
  financialResults: {
    grossPnl: string;
    brokerage: string;
    exchangeCharges: string;
    taxes: string;
    otherCharges: string;
    totalCharges: string;
    netRealizedPnl: string;
    returnOnAllocatedPct: string | null;
    returnOnStartingPct: string | null;
  };
}

/**
 * Authoritative PostgreSQL Trade Calendar & Daily Trade Record Service.
 * Retains immutable historical daily records across restarts, logouts, and future config changes.
 */
export class TradeCalendarService {
  /**
   * Records a No-Trade or Blocked day in TradeCalendar so it never disappears from the calendar.
   */
  async recordNoTradeOrBlockedDay(params: {
    tradingDate?: string;
    strategyStatus: StrategyStatus;
    tradeStatus: 'NO_TRADE' | 'BLOCKED';
    reason: string;
    signalDirection?: OptionType | null;
  }): Promise<void> {
    const tradingDate = params.tradingDate ?? getIstDateString();

    await prisma.$transaction(async (tx) => {
      const tradingDay = await tx.tradingDays.upsert({
        where: { tradingDate },
        create: { tradingDate },
        update: {},
      });

      const existing = await tx.tradeCalendar.findUnique({ where: { tradingDate } });
      // Never overwrite an already completed PROFIT/LOSS day
      if (existing && (existing.tradeStatus === 'PROFIT' || existing.tradeStatus === 'LOSS')) {
        return;
      }

      await tx.tradeCalendar.upsert({
        where: { tradingDate },
        create: {
          tradingDayId: tradingDay.id,
          tradingDate,
          strategyStatus: params.strategyStatus,
          tradeStatus: params.tradeStatus,
          signalDirection: params.signalDirection ?? null,
          netPnl: '0.0000',
          noTradeReason: params.reason,
        },
        update: {
          strategyStatus: params.strategyStatus,
          tradeStatus: params.tradeStatus,
          ...(params.signalDirection ? { signalDirection: params.signalDirection } : {}),
          noTradeReason: params.reason,
        },
      });
    });
  }

  /**
   * Records entry fill (marks day as PARTIAL_OR_UNRESOLVED until trade is fully closed).
   */
  async recordEntryExecution(params: {
    tradingDate: string;
    tradingDayId: string;
    signalDetails: Record<string, unknown>;
    contractDetails: Record<string, unknown>;
    signalDirection: OptionType;
    orderId: string;
    brokerOrderId: string | null;
    requestedLots: number;
    requestedQuantity: number;
    filledLots: number;
    filledQuantity: number;
    entryPremium: Decimal;
    averageEntryPrice: Decimal;
    entryTimestamp: Date;
    initialStopLoss: Decimal;
    breakevenPrice: Decimal;
  }): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await tx.tradeCalendar.upsert({
        where: { tradingDate: params.tradingDate },
        create: {
          tradingDayId: params.tradingDayId,
          tradingDate: params.tradingDate,
          strategyStatus: 'INITIAL_SL_ACTIVE',
          tradeStatus: 'PARTIAL_OR_UNRESOLVED',
          signalDirection: params.signalDirection,
          netPnl: '0.0000',
          noTradeReason: null,
        },
        update: {
          strategyStatus: 'INITIAL_SL_ACTIVE',
          tradeStatus: 'PARTIAL_OR_UNRESOLVED',
          signalDirection: params.signalDirection,
          noTradeReason: null,
        },
      });

      await tx.dailyTradeRecord.upsert({
        where: { tradingDate: params.tradingDate },
        create: {
          tradingDayId: params.tradingDayId,
          tradingDate: params.tradingDate,
          signalDetails: params.signalDetails as Prisma.InputJsonValue,
          contractDetails: params.contractDetails as Prisma.InputJsonValue,
          orderId: params.orderId,
          brokerOrderId: params.brokerOrderId,
          requestedLots: params.requestedLots,
          requestedQuantity: params.requestedQuantity,
          filledLots: params.filledLots,
          filledQuantity: params.filledQuantity,
          entryPremium: params.entryPremium.toFixed(4),
          averageEntryPrice: params.averageEntryPrice.toFixed(4),
          entryTimestamp: params.entryTimestamp,
          initialStopLoss: params.initialStopLoss.toFixed(4),
          breakevenPrice: params.breakevenPrice.toFixed(4),
          finalStopLoss: params.initialStopLoss.toFixed(4),
        },
        update: {
          orderId: params.orderId,
          brokerOrderId: params.brokerOrderId,
          filledLots: params.filledLots,
          filledQuantity: params.filledQuantity,
          averageEntryPrice: params.averageEntryPrice.toFixed(4),
          initialStopLoss: params.initialStopLoss.toFixed(4),
          breakevenPrice: params.breakevenPrice.toFixed(4),
          finalStopLoss: params.initialStopLoss.toFixed(4),
        },
      });
    });
  }

  /**
   * Records breakeven activation on the daily record.
   */
  async recordBreakevenActivated(tradingDate: string, newStopLoss: Decimal, activatedAt: Date): Promise<void> {
    await prisma.dailyTradeRecord.updateMany({
      where: { tradingDate },
      data: {
        breakevenTimestamp: activatedAt,
        finalStopLoss: newStopLoss.toFixed(4),
      },
    });
  }

  /**
   * Atomically finalizes TradeCalendar and DailyTradeRecord when a position fully closes.
   * For LIVE trades, uses exact realized Gross P&L and Zebu MYNT charges (never local tax estimates).
   */
  async recordTradeClosed(params: {
    tradingDate: string;
    tradingDayId: string;
    signalDirection: OptionType;
    quantity: number;
    entryPrice: Decimal;
    exitPrice: Decimal;
    exitTimestamp: Date;
    exitReason: ExitReason;
    finalStopLoss: Decimal;
    isSimulated?: boolean;
    grossPnlOverride?: Decimal;
    actualChargesTotal?: Decimal;
  }): Promise<void> {
    const grossPnl = params.grossPnlOverride ?? params.exitPrice.minus(params.entryPrice).mul(params.quantity);
    const useZebuActual = params.isSimulated === false || params.actualChargesTotal !== undefined;
    const charges = useZebuActual
      ? {
          brokerage: (params.actualChargesTotal ?? new Decimal(0)).toDecimalPlaces(4),
          exchangeCharges: new Decimal(0),
          taxes: new Decimal(0),
          otherCharges: new Decimal(0),
          totalCharges: (params.actualChargesTotal ?? new Decimal(0)).toDecimalPlaces(4),
        }
      : estimateRoundTripDetailedCharges({
          buyPrice: params.entryPrice,
          sellPrice: params.exitPrice,
          quantity: params.quantity,
        });
    const singleNetPnl = grossPnl.minus(charges.totalCharges);

    await prisma.$transaction(async (tx) => {
      // Aggregate across ALL closed positions for this tradingDate (handles multi-strike 2, 3, 5, 7, 9, 11 legs accurately!)
      const closedLegs = tx.positions?.findMany
        ? await tx.positions.findMany({
            where: { tradingDate: params.tradingDate, isOpen: false },
          })
        : [];

      let aggGrossPnl = grossPnl;
      let aggTotalCharges = charges.totalCharges;
      let aggNetPnl = singleNetPnl;
      let aggFilledLots = 0;
      let aggFilledQty = 0;

      if (closedLegs.length > 0) {
        aggGrossPnl = new Decimal(0);
        aggTotalCharges = new Decimal(0);
        aggNetPnl = new Decimal(0);
        for (const leg of closedLegs) {
          if (leg.grossPnl !== null) aggGrossPnl = aggGrossPnl.plus(new Decimal(leg.grossPnl.toString()));
          if (leg.estimatedCharges !== null) aggTotalCharges = aggTotalCharges.plus(new Decimal(leg.estimatedCharges.toString()));
          if (leg.netPnl !== null) aggNetPnl = aggNetPnl.plus(new Decimal(leg.netPnl.toString()));
          aggFilledLots += leg.lots;
          aggFilledQty += leg.totalEntryQuantity;
        }
      }

      const brokerageDisplay = useZebuActual ? aggTotalCharges : charges.brokerage;
      const exchDisplay = useZebuActual ? new Decimal(0) : charges.exchangeCharges;
      const taxesDisplay = useZebuActual ? new Decimal(0) : charges.taxes;
      const otherDisplay = useZebuActual ? new Decimal(0) : charges.otherCharges;

      const tradeStatus: CalendarTradeStatus = aggNetPnl.gte(0) ? 'PROFIT' : 'LOSS';
      const capSnap = await tx.dailyCapitalSnapshot.findUnique({ where: { tradingDate: params.tradingDate } });
      const allocated = capSnap ? new Decimal(capSnap.allocatedCapital.toString()) : null;
      const starting = capSnap ? new Decimal(capSnap.startingCapital.toString()) : null;

      const returnOnAllocatedPct =
        allocated && allocated.gt(0) ? aggNetPnl.div(allocated).mul(100).toDecimalPlaces(4) : null;
      const returnOnStartingPct =
        starting && starting.gt(0) ? aggNetPnl.div(starting).mul(100).toDecimalPlaces(4) : null;

      await tx.tradeCalendar.upsert({
        where: { tradingDate: params.tradingDate },
        create: {
          tradingDayId: params.tradingDayId,
          tradingDate: params.tradingDate,
          strategyStatus: 'TRADE_CLOSED',
          tradeStatus,
          signalDirection: params.signalDirection,
          netPnl: aggNetPnl.toFixed(4),
          noTradeReason: null,
        },
        update: {
          strategyStatus: 'TRADE_CLOSED',
          tradeStatus,
          signalDirection: params.signalDirection,
          netPnl: aggNetPnl.toFixed(4),
          noTradeReason: null,
        },
      });

      await tx.dailyTradeRecord.upsert({
        where: { tradingDate: params.tradingDate },
        create: {
          tradingDayId: params.tradingDayId,
          tradingDate: params.tradingDate,
          entryPremium: params.entryPrice.toFixed(4),
          averageEntryPrice: params.entryPrice.toFixed(4),
          exitPremium: params.exitPrice.toFixed(4),
          exitTimestamp: params.exitTimestamp,
          finalStopLoss: params.finalStopLoss.toFixed(4),
          ...(aggFilledLots > 0 ? { filledLots: aggFilledLots, filledQuantity: aggFilledQty } : {}),
          grossPnl: aggGrossPnl.toFixed(4),
          brokerage: brokerageDisplay.toFixed(4),
          exchangeCharges: exchDisplay.toFixed(4),
          taxes: taxesDisplay.toFixed(4),
          otherCharges: otherDisplay.toFixed(4),
          totalCharges: aggTotalCharges.toFixed(4),
          netPnl: aggNetPnl.toFixed(4),
          returnOnAllocatedPct: returnOnAllocatedPct ? returnOnAllocatedPct.toFixed(4) : null,
          returnOnStartingPct: returnOnStartingPct ? returnOnStartingPct.toFixed(4) : null,
          exitReason: params.exitReason,
        },
        update: {
          exitPremium: params.exitPrice.toFixed(4),
          exitTimestamp: params.exitTimestamp,
          finalStopLoss: params.finalStopLoss.toFixed(4),
          ...(aggFilledLots > 0 ? { filledLots: aggFilledLots, filledQuantity: aggFilledQty } : {}),
          grossPnl: aggGrossPnl.toFixed(4),
          brokerage: brokerageDisplay.toFixed(4),
          exchangeCharges: exchDisplay.toFixed(4),
          taxes: taxesDisplay.toFixed(4),
          otherCharges: otherDisplay.toFixed(4),
          totalCharges: aggTotalCharges.toFixed(4),
          netPnl: aggNetPnl.toFixed(4),
          returnOnAllocatedPct: returnOnAllocatedPct ? returnOnAllocatedPct.toFixed(4) : null,
          returnOnStartingPct: returnOnStartingPct ? returnOnStartingPct.toFixed(4) : null,
          exitReason: params.exitReason,
        },
      });
    });
  }

  /**
   * Lists all calendar days in a given month (YYYY-MM).
   */
  async getMonthEntries(yearMonth: string) {
    const entries = await prisma.tradeCalendar.findMany({
      where: {
        tradingDate: {
          startsWith: yearMonth,
        },
      },
      orderBy: { tradingDate: 'asc' },
    });

    return entries.map((e) => ({
      id: e.id,
      tradingDate: e.tradingDate,
      strategyStatus: e.strategyStatus,
      tradeStatus: e.tradeStatus,
      signalDirection: e.signalDirection,
      netPnl: new Decimal(e.netPnl.toString()).toFixed(2),
      noTradeReason: e.noTradeReason,
    }));
  }

  /**
   * Computes combined P&L across ALL dates recorded in TradeCalendar using exact Decimal math.
   */
  async getAllDatesSummary() {
    const allEntries = await prisma.tradeCalendar.findMany();
    let combinedNetPnl = new Decimal(0);
    let profitableDays = 0;
    let losingDays = 0;
    let noTradeDays = 0;

    for (const e of allEntries) {
      combinedNetPnl = combinedNetPnl.plus(new Decimal(e.netPnl.toString()));
      if (e.tradeStatus === 'PROFIT') profitableDays += 1;
      else if (e.tradeStatus === 'LOSS') losingDays += 1;
      else if (e.tradeStatus === 'NO_TRADE') noTradeDays += 1;
    }

    return {
      combinedNetPnl: combinedNetPnl.toFixed(2),
      totalDays: allEntries.length,
      profitableDays,
      losingDays,
      noTradeDays,
    };
  }

  /**
   * Retrieves the complete detailed daily trading record for a clicked calendar date (YYYY-MM-DD).
   */
  async getDayDetail(tradingDate: string): Promise<CalendarDayDetail | null> {
    const tradingDay = await prisma.tradingDays.findUnique({
      where: { tradingDate },
      include: {
        capitalSnapshot: true,
        tradeCalendar: true,
        dailyTradeRecord: true,
        signals: { orderBy: { detectedAt: 'asc' }, take: 1, include: { selectedContract: true } },
      },
    });

    if (!tradingDay) return null;

    const cap = tradingDay.capitalSnapshot;
    const cal = tradingDay.tradeCalendar;
    const rec = tradingDay.dailyTradeRecord;
    const sig = tradingDay.signals[0] ?? null;

    const sigJson = (rec?.signalDetails as Record<string, unknown> | null) ?? null;
    const conJson = (rec?.contractDetails as Record<string, unknown> | null) ?? null;

    const fmt = (val: { toString(): string } | null | undefined, fallback: string | null = null) =>
      val !== null && val !== undefined ? new Decimal(val.toString()).toFixed(2) : fallback;

    const filledLots = rec?.filledLots ?? 0;

    return {
      tradingDate,
      summary: {
        numberOfTrades: filledLots > 0 ? 1 : 0,
        totalLotsTraded: filledLots,
        capitalAllocated: fmt(cap?.allocatedCapital),
        actualCapitalUsed: fmt(cap?.actualCapitalUsed),
        grossPnl: fmt(rec?.grossPnl, '0.00')!,
        totalCharges: fmt(rec?.totalCharges, '0.00')!,
        netPnl: fmt(rec?.netPnl ?? cal?.netPnl, '0.00')!,
        finalTradeStatus: cal?.tradeStatus ?? 'NO_TRADE',
        noTradeReason: cal?.noTradeReason ?? null,
      },
      accountInfo: {
        tradingDate,
        startingCapital: fmt(cap?.startingCapital),
        availableFundsAtStart: fmt(cap?.availableFunds),
        allocationMode: cap?.allocationMode ?? null,
        capitalPercentage: fmt(cap?.capitalPercentage),
        allocatedCapital: fmt(cap?.allocatedCapital),
        actualFundsCommitted: fmt(cap?.actualCapitalUsed),
        remainingUnallocatedCapital: fmt(cap?.remainingCapital),
      },
      strategyInfo: {
        strategyName: 'SENSEX Momentum Options',
        dayOpenReference: fmt(tradingDay.dayOpenSynthetic),
        ceTrigger: fmt(tradingDay.ceTrigger),
        peTrigger: fmt(tradingDay.peTrigger),
        signalTime: sig?.detectedAt.toISOString() ?? (sigJson?.detectedAt as string | null) ?? null,
        signalDirection: cal?.signalDirection ?? sig?.signalType ?? null,
        signalCandleClose: fmt(sig?.candleCloseSynthetic) ?? (sigJson?.candleCloseSynthetic as string | null) ?? null,
        selectedAtmStrike: sig?.calculatedAtmStrike ?? (conJson?.strike as number | null) ?? null,
        selectedExpiry: sig?.selectedContract?.expiryDate ?? (conJson?.expiry as string | null) ?? null,
        selectedContract: sig?.selectedContract?.tradingSymbol ?? (conJson?.tradingSymbol as string | null) ?? null,
      },
      executionInfo: {
        orderId: rec?.orderId ?? null,
        brokerOrderId: rec?.brokerOrderId ?? null,
        requestedLots: rec?.requestedLots ?? 0,
        requestedQuantity: rec?.requestedQuantity ?? 0,
        filledLots: rec?.filledLots ?? 0,
        filledQuantity: rec?.filledQuantity ?? 0,
        entryPremium: fmt(rec?.entryPremium),
        averageEntryPrice: fmt(rec?.averageEntryPrice),
        entryTimestamp: rec?.entryTimestamp?.toISOString() ?? null,
        actualExecutionCharges: fmt(rec?.totalCharges),
      },
      riskManagement: {
        initialStopLoss: fmt(rec?.initialStopLoss),
        breakevenPrice: fmt(rec?.breakevenPrice),
        breakevenTimestamp: rec?.breakevenTimestamp?.toISOString() ?? null,
        finalStopLoss: fmt(rec?.finalStopLoss),
        exitTimestamp: rec?.exitTimestamp?.toISOString() ?? null,
        exitPremium: fmt(rec?.exitPremium),
        exitReason: rec?.exitReason ?? null,
      },
      financialResults: {
        grossPnl: fmt(rec?.grossPnl, '0.00')!,
        brokerage: fmt(rec?.brokerage, '0.00')!,
        exchangeCharges: fmt(rec?.exchangeCharges, '0.00')!,
        taxes: fmt(rec?.taxes, '0.00')!,
        otherCharges: fmt(rec?.otherCharges, '0.00')!,
        totalCharges: fmt(rec?.totalCharges, '0.00')!,
        netRealizedPnl: fmt(rec?.netPnl, '0.00')!,
        returnOnAllocatedPct: fmt(rec?.returnOnAllocatedPct),
        returnOnStartingPct: fmt(rec?.returnOnStartingPct),
      },
    };
  }
}
