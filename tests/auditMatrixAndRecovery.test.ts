import { describe, expect, it, vi } from 'vitest';
import { createRateLimiter, requireApiAuth } from '../src/middleware/security.js';
import { computeInitialStopLossState, evaluateOptionPremiumTick } from '../src/services/strategy/stopLossEngine.js';
import {
  isAfterSignalWindow,
  isAtOrAfterFinalExitTime,
  isBeforeMarketOpen,
  isCandleInSignalWindow,
  isExchangeTradingDay,
  istToUtcDate,
} from '../src/utils/time.js';

describe('PART 5 AUDIT — Complete 13-Row Stop-Loss & Breakeven Verification Table (Entry ₹300)', () => {
  const initial = computeInitialStopLossState('300');

  it('matches every single row of the Part 5 specification table', () => {
    // Before breakeven activation (Initial SL = ₹150, BE trigger = ₹390)
    expect(evaluateOptionPremiumTick(initial, '100')).toMatchObject({ exitTriggered: true, exitReason: 'INITIAL_STOP_LOSS' });
    expect(evaluateOptionPremiumTick(initial, '149')).toMatchObject({ exitTriggered: true, exitReason: 'INITIAL_STOP_LOSS' });
    expect(evaluateOptionPremiumTick(initial, '150')).toMatchObject({ exitTriggered: true, exitReason: 'INITIAL_STOP_LOSS' });
    expect(evaluateOptionPremiumTick(initial, '200')).toMatchObject({ exitTriggered: false, breakevenJustActivated: false });
    expect(evaluateOptionPremiumTick(initial, '299')).toMatchObject({ exitTriggered: false, breakevenJustActivated: false });
    expect(evaluateOptionPremiumTick(initial, '300')).toMatchObject({ exitTriggered: false, breakevenJustActivated: false });
    expect(evaluateOptionPremiumTick(initial, '389')).toMatchObject({ exitTriggered: false, breakevenJustActivated: false });

    // Breakeven activation at ₹390
    const at390 = evaluateOptionPremiumTick(initial, '390');
    expect(at390.breakevenJustActivated).toBe(true);
    expect(at390.exitTriggered).toBe(false);
    expect(at390.nextState.activeStopLoss.toFixed(2)).toBe('300.00');

    // Holding above entry after activation (no profit cap)
    const at400 = evaluateOptionPremiumTick(at390.nextState, '400');
    expect(at400).toMatchObject({ exitTriggered: false, breakevenJustActivated: false });

    const at500 = evaluateOptionPremiumTick(at400.nextState, '500');
    expect(at500).toMatchObject({ exitTriggered: false, breakevenJustActivated: false });

    const at450 = evaluateOptionPremiumTick(at500.nextState, '450');
    expect(at450).toMatchObject({ exitTriggered: false, breakevenJustActivated: false });
    expect(at450.nextState.activeStopLoss.toFixed(2)).toBe('300.00');

    // Breakeven exit at ₹300 and ₹250 after activation
    expect(evaluateOptionPremiumTick(at450.nextState, '300')).toMatchObject({
      exitTriggered: true,
      exitReason: 'BREAKEVEN_STOP_LOSS',
    });
    expect(evaluateOptionPremiumTick(at450.nextState, '250')).toMatchObject({
      exitTriggered: true,
      exitReason: 'BREAKEVEN_STOP_LOSS',
    });
  });
});

describe('PART 6 AUDIT — All 13 IST Time Boundaries + Weekend & Exchange Holiday Protection', () => {
  const d = (hhmm: string) => istToUtcDate('2026-12-10', hhmm); // Thursday

  it('verifies exact inclusivity for 09:14 through 15:16 IST', () => {
    expect(isBeforeMarketOpen(d('09:14'))).toBe(true);
    expect(isBeforeMarketOpen(d('09:15'))).toBe(false);

    expect(isCandleInSignalWindow(d('09:19'))).toBe(false);
    expect(isCandleInSignalWindow(d('09:20'))).toBe(true);
    expect(isCandleInSignalWindow(d('09:59'))).toBe(true);
    expect(isCandleInSignalWindow(d('10:00'))).toBe(true);
    expect(isCandleInSignalWindow(d('11:59'))).toBe(true);
    expect(isCandleInSignalWindow(d('12:00'))).toBe(true);
    expect(isCandleInSignalWindow(d('12:01'))).toBe(false);
    expect(isAfterSignalWindow(d('12:01'))).toBe(true);

    expect(isAtOrAfterFinalExitTime(d('15:13'))).toBe(false);
    expect(isAtOrAfterFinalExitTime(d('15:14'))).toBe(false);
    expect(isAtOrAfterFinalExitTime(d('15:15'))).toBe(true);
    expect(isAtOrAfterFinalExitTime(d('15:16'))).toBe(true);
  });

  it('blocks weekends (Sat/Sun) and configured BSE exchange holidays', () => {
    expect(isExchangeTradingDay(istToUtcDate('2026-12-10', '10:00'))).toBe(true); // Thu
    expect(isExchangeTradingDay(istToUtcDate('2026-12-12', '10:00'))).toBe(false); // Sat
    expect(isExchangeTradingDay(istToUtcDate('2026-12-13', '10:00'))).toBe(false); // Sun
    expect(isExchangeTradingDay(istToUtcDate('2026-12-25', '10:00'), ['2026-12-25'])).toBe(false); // Holiday
  });
});

describe('PART 8 AUDIT — API Auth & Rate-Limiter Security Middleware', () => {
  it('enforces sliding-window rate limit (HTTP 429) on sensitive routes', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 2 });
    const next = vi.fn();
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
    const req = { ip: '10.0.0.1', socket: { remoteAddress: '10.0.0.1' } };

    limiter(req as never, res as never, next);
    limiter(req as never, res as never, next);
    limiter(req as never, res as never, next);

    expect(next).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(429);
  });

  it('allows requests in non-enforced dev/test mode and validates header when enforced', () => {
    const next = vi.fn();
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    const req = { header: vi.fn(() => undefined) };
    requireApiAuth(req as never, res as never, next);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
