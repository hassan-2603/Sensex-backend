import { describe, expect, it } from 'vitest';
import { runHistoricalBacktest } from '../src/services/strategy/backtester.js';
import {
  getIstParts,
  isAfterSignalWindow,
  isAtOrAfterFinalExitTime,
  isCandleInSignalWindow,
  istToUtcDate,
} from '../src/utils/time.js';

describe('Time & IST Scheduling Tests', () => {
  it('correctly converts IST times independent of server/browser locale', () => {
    const d0915 = istToUtcDate('2026-12-10', '09:15', 0);
    // 09:15 IST == 03:45 UTC
    expect(d0915.toISOString()).toBe('2026-12-10T03:45:00.000Z');
    const parts = getIstParts(d0915);
    expect(parts.dateString).toBe('2026-12-10');
    expect(parts.hhmm).toBe('09:15');
  });

  it('enforces exact 09:20–12:00 IST inclusive signal window', () => {
    expect(isCandleInSignalWindow(istToUtcDate('2026-12-10', '09:19'))).toBe(false);
    expect(isCandleInSignalWindow(istToUtcDate('2026-12-10', '09:20'))).toBe(true);
    expect(isCandleInSignalWindow(istToUtcDate('2026-12-10', '12:00'))).toBe(true);
    expect(isCandleInSignalWindow(istToUtcDate('2026-12-10', '12:01'))).toBe(false);
    expect(isAfterSignalWindow(istToUtcDate('2026-12-10', '12:00'))).toBe(false);
    expect(isAfterSignalWindow(istToUtcDate('2026-12-10', '12:01'))).toBe(true);
  });

  it('keeps position open before 15:15 IST and exits at 15:15 IST', () => {
    expect(isAtOrAfterFinalExitTime(istToUtcDate('2026-12-10', '15:14', 59))).toBe(false);
    expect(isAtOrAfterFinalExitTime(istToUtcDate('2026-12-10', '15:15', 0))).toBe(true);
    expect(isAtOrAfterFinalExitTime(istToUtcDate('2026-12-10', '15:16', 0))).toBe(true);
  });

  it('backtester holds winning position without target and exits at 15:15 IST', () => {
    const report = runHistoricalBacktest([
      {
        tradingDate: '2026-12-10',
        dayOpenSynthetic: '84000',
        lotSize: 20,
        lots: 1,
        slippagePoints: '0',
        brokeragePerOrder: '20',
        syntheticCandles: [
          {
            minuteStart: istToUtcDate('2026-12-10', '09:25'),
            open: '84300',
            high: '84450',
            low: '84290',
            close: '84430', // >= 84420 CE trigger
          },
        ],
        ceOptionCandles: [
          {
            minuteStart: istToUtcDate('2026-12-10', '09:26'),
            open: '300',
            high: '350',
            low: '290',
            close: '340',
          },
          {
            minuteStart: istToUtcDate('2026-12-10', '11:00'),
            open: '340',
            high: '420', // >= 390 triggers breakeven!
            low: '335',
            close: '410',
          },
          {
            minuteStart: istToUtcDate('2026-12-10', '15:14'),
            open: '410',
            high: '520',
            low: '405',
            close: '510', // still open before 15:15
          },
          {
            minuteStart: istToUtcDate('2026-12-10', '15:15'),
            open: '510',
            high: '515',
            low: '500',
            close: '505', // mandatory 15:15 exit
          },
        ],
        peOptionCandles: [],
      },
    ]);

    expect(report.isHypothetical).toBe(true);
    expect(report.totalTrades).toBe(1);
    expect(report.trades[0].exitReason).toBe('TIME_EXIT_15_15');
    expect(report.trades[0].breakevenActivated).toBe(true);
    expect(report.trades[0].entryPrice).toBe('300.00');
    expect(report.trades[0].exitPrice).toBe('505.00');
    expect(Number(report.netProfit)).toBeGreaterThan(0);
  });
});
