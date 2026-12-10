import { OptionType } from '@prisma/client';
import { calculateSensexAtmStrike, Decimal } from '../../utils/decimal.js';
import { isCandleInSignalWindow } from '../../utils/time.js';

export interface TriggerLevels {
  dayOpenSynthetic: Decimal;
  ceTrigger: Decimal;
  peTrigger: Decimal;
}

export interface SignalCandidateCandle {
  minuteStart: Date;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  isComplete: boolean;
}

export interface SignalEvaluationResult {
  triggered: boolean;
  signalType: OptionType | null;
  triggerLevel: Decimal | null;
  atmStrike: number | null;
  reason: string;
}

/**
 * Calculates full-precision CE (+0.5%) and PE (-0.5%) triggers from the 09:15 synthetic SENSEX reference.
 * Never rounds triggers before comparisons.
 */
export function computeTriggerLevels(dayOpenSynthetic: Decimal.Value): TriggerLevels {
  const open = new Decimal(dayOpenSynthetic);
  if (open.lte(0)) {
    throw new Error(`Invalid dayOpenSynthetic: ${open.toString()}`);
  }
  return {
    dayOpenSynthetic: open,
    ceTrigger: open.mul('1.005'),
    peTrigger: open.mul('0.995'),
  };
}

/**
 * Evaluates a 1-minute synthetic SENSEX candle against the exact strategy rules:
 * - Only completed candles qualify (never unfinished candles)
 * - Only candles within 09:20 to 12:00 IST inclusive qualify
 * - Only candle CLOSE is compared (never high or low)
 * - One trade per day: blocked if dailyLocked is true
 */
export function evaluateCompletedCandleSignal(params: {
  candle: SignalCandidateCandle;
  triggers: TriggerLevels;
  dailyLocked: boolean;
  lastEvaluatedMinuteMs?: number | null;
}): SignalEvaluationResult {
  const { candle, triggers, dailyLocked, lastEvaluatedMinuteMs } = params;

  if (dailyLocked) {
    return {
      triggered: false,
      signalType: null,
      triggerLevel: null,
      atmStrike: null,
      reason: 'Daily trade limit already reached; strategy is locked for today.',
    };
  }

  if (!candle.isComplete) {
    return {
      triggered: false,
      signalType: null,
      triggerLevel: null,
      atmStrike: null,
      reason: 'Candle is unfinished; only completed 1-minute candles qualify.',
    };
  }

  if (lastEvaluatedMinuteMs != null && candle.minuteStart.getTime() <= lastEvaluatedMinuteMs) {
    return {
      triggered: false,
      signalType: null,
      triggerLevel: null,
      atmStrike: null,
      reason: 'Candle already evaluated; duplicate trigger prevented.',
    };
  }

  if (!isCandleInSignalWindow(candle.minuteStart)) {
    return {
      triggered: false,
      signalType: null,
      triggerLevel: null,
      atmStrike: null,
      reason: 'Candle is outside the 09:20–12:00 IST signal window.',
    };
  }

  // Compare ONLY candle close against full-precision triggers
  if (candle.close.gte(triggers.ceTrigger)) {
    return {
      triggered: true,
      signalType: 'CE',
      triggerLevel: triggers.ceTrigger,
      atmStrike: calculateSensexAtmStrike(candle.close),
      reason: `CE signal: synthetic candle close ${candle.close.toFixed(2)} >= CE trigger ${triggers.ceTrigger.toFixed(4)}`,
    };
  }

  if (candle.close.lte(triggers.peTrigger)) {
    return {
      triggered: true,
      signalType: 'PE',
      triggerLevel: triggers.peTrigger,
      atmStrike: calculateSensexAtmStrike(candle.close),
      reason: `PE signal: synthetic candle close ${candle.close.toFixed(2)} <= PE trigger ${triggers.peTrigger.toFixed(4)}`,
    };
  }

  return {
    triggered: false,
    signalType: null,
    triggerLevel: null,
    atmStrike: null,
    reason: 'Candle close remained between PE and CE triggers.',
  };
}
