import { describe, expect, it } from 'vitest';
import { computeSyntheticSensex } from '../src/services/market/syntheticParity.js';
import { computeTriggerLevels, evaluateCompletedCandleSignal } from '../src/services/strategy/signalEvaluator.js';
import { Decimal } from '../src/utils/decimal.js';
import { istToUtcDate } from '../src/utils/time.js';

describe('Signal Tests — SENSEX Momentum Strategy', () => {
  const triggers = computeTriggerLevels('84000');

  it('computes exact CE (+0.5% = 84420) and PE (-0.5% = 83580) triggers for 84,000 open', () => {
    expect(triggers.ceTrigger.toFixed(4)).toBe('84420.0000');
    expect(triggers.peTrigger.toFixed(4)).toBe('83580.0000');
  });

  it('does NOT trigger CE when synthetic candle closes at 84,419', () => {
    const res = evaluateCompletedCandleSignal({
      candle: {
        minuteStart: istToUtcDate('2026-12-10', '09:25'),
        open: new Decimal('84100'),
        high: new Decimal('84450'), // wick crosses trigger, but close does not!
        low: new Decimal('84050'),
        close: new Decimal('84419'),
        isComplete: true,
      },
      triggers,
      dailyLocked: false,
    });
    expect(res.triggered).toBe(false);
    expect(res.signalType).toBeNull();
  });

  it('triggers CE when completed candle closes at 84,420', () => {
    const res = evaluateCompletedCandleSignal({
      candle: {
        minuteStart: istToUtcDate('2026-12-10', '09:25'),
        open: new Decimal('84300'),
        high: new Decimal('84430'),
        low: new Decimal('84290'),
        close: new Decimal('84420'),
        isComplete: true,
      },
      triggers,
      dailyLocked: false,
    });
    expect(res.triggered).toBe(true);
    expect(res.signalType).toBe('CE');
    expect(res.atmStrike).toBe(84400);
  });

  it('triggers PE when completed candle closes at 83,580', () => {
    const res = evaluateCompletedCandleSignal({
      candle: {
        minuteStart: istToUtcDate('2026-12-10', '10:15'),
        open: new Decimal('83700'),
        high: new Decimal('83710'),
        low: new Decimal('83550'),
        close: new Decimal('83580'),
        isComplete: true,
      },
      triggers,
      dailyLocked: false,
    });
    expect(res.triggered).toBe(true);
    expect(res.signalType).toBe('PE');
    expect(res.atmStrike).toBe(83600);
  });

  it('does NOT trigger on an unfinished candle crossing the trigger', () => {
    const res = evaluateCompletedCandleSignal({
      candle: {
        minuteStart: istToUtcDate('2026-12-10', '09:30'),
        open: new Decimal('84300'),
        high: new Decimal('84500'),
        low: new Decimal('84300'),
        close: new Decimal('84480'),
        isComplete: false,
      },
      triggers,
      dailyLocked: false,
    });
    expect(res.triggered).toBe(false);
  });

  it('blocks a second qualifying signal after the first trade locks the day', () => {
    const res = evaluateCompletedCandleSignal({
      candle: {
        minuteStart: istToUtcDate('2026-12-10', '10:30'),
        open: new Decimal('84400'),
        high: new Decimal('84600'),
        low: new Decimal('84400'),
        close: new Decimal('84550'),
        isComplete: true,
      },
      triggers,
      dailyLocked: true,
    });
    expect(res.triggered).toBe(false);
  });

  it('rejects signals after 12:00 IST', () => {
    const res = evaluateCompletedCandleSignal({
      candle: {
        minuteStart: istToUtcDate('2026-12-10', '12:01'),
        open: new Decimal('84400'),
        high: new Decimal('84500'),
        low: new Decimal('84400'),
        close: new Decimal('84450'),
        isComplete: true,
      },
      triggers,
      dailyLocked: false,
    });
    expect(res.triggered).toBe(false);
  });

  it('computes synthetic parity CE - PE + Strike and rejects mismatched strikes or stale/skewed quotes', () => {
    const now = new Date('2026-12-10T04:00:00.000Z');
    const valid = computeSyntheticSensex({
      ceQuote: {
        exchange: 'BFO',
        token: '101',
        tradingSymbol: 'SENSEX26D1284000CE',
        strike: 84000,
        expiry: '2026-12-12',
        optionType: 'CE',
        ltp: new Decimal('320.50'),
        timestamp: now,
      },
      peQuote: {
        exchange: 'BFO',
        token: '102',
        tradingSymbol: 'SENSEX26D1284000PE',
        strike: 84000,
        expiry: '2026-12-12',
        optionType: 'PE',
        ltp: new Decimal('280.50'),
        timestamp: new Date(now.getTime() + 1000),
      },
      policyUsed: 'FIXED_0915_ATM',
      now,
    });
    expect(valid.valid).toBe(true);
    expect(valid.syntheticSensex?.toFixed(2)).toBe('84040.00');

    const mismatchedStrike = computeSyntheticSensex({
      ceQuote: {
        exchange: 'BFO',
        token: '101',
        tradingSymbol: 'SENSEX26D1284000CE',
        strike: 84000,
        expiry: '2026-12-12',
        optionType: 'CE',
        ltp: new Decimal('320'),
        timestamp: now,
      },
      peQuote: {
        exchange: 'BFO',
        token: '103',
        tradingSymbol: 'SENSEX26D1284100PE',
        strike: 84100,
        expiry: '2026-12-12',
        optionType: 'PE',
        ltp: new Decimal('280'),
        timestamp: now,
      },
      policyUsed: 'FIXED_0915_ATM',
      now,
    });
    expect(mismatchedStrike.valid).toBe(false);
  });
});
