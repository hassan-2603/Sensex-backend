import { ExitReason } from '@prisma/client';
import { Decimal } from '../../utils/decimal.js';

export interface OptionStopLossState {
  entryPrice: Decimal;
  initialStopLoss: Decimal;
  activeStopLoss: Decimal;
  breakevenTriggerPrice: Decimal;
  breakevenActivated: boolean;
}

export interface StopLossEvaluation {
  nextState: OptionStopLossState;
  breakevenJustActivated: boolean;
  exitTriggered: boolean;
  exitReason: ExitReason | null;
}

/**
 * Computes exact initial stop-loss (50% of actual entry premium)
 * and breakeven activation level (130% of actual entry premium).
 * Never uses index-point proxies or fixed premium assumptions.
 */
export function computeInitialStopLossState(actualWeightedEntryPrice: Decimal.Value): OptionStopLossState {
  const entry = new Decimal(actualWeightedEntryPrice);
  if (entry.lte(0)) {
    throw new Error(`Entry price must be positive, got ${entry.toString()}`);
  }
  const initialSl = entry.mul('0.50');
  const breakevenTrigger = entry.mul('1.30');

  return {
    entryPrice: entry,
    initialStopLoss: initialSl,
    activeStopLoss: initialSl,
    breakevenTriggerPrice: breakevenTrigger,
    breakevenActivated: false,
  };
}

/**
 * Evaluates a live actual option premium tick against the position's stop-loss & breakeven rules:
 * - If premium >= entry * 1.30 (and not yet activated), activates breakeven ONCE and raises SL to entry.
 * - Stop-loss can ONLY move upward (never moves back to initial SL after activation).
 * - If premium <= activeStopLoss, triggers exit (INITIAL_STOP_LOSS or BREAKEVEN_STOP_LOSS).
 * - Never sets a profit target; profits run uncapped.
 */
export function evaluateOptionPremiumTick(
  currentState: OptionStopLossState,
  currentOptionPremium: Decimal.Value
): StopLossEvaluation {
  const ltp = new Decimal(currentOptionPremium);
  if (ltp.lte(0)) {
    return {
      nextState: currentState,
      breakevenJustActivated: false,
      exitTriggered: false,
      exitReason: null,
    };
  }

  let breakevenActivated = currentState.breakevenActivated;
  let activeStopLoss = currentState.activeStopLoss;
  let breakevenJustActivated = false;

  // Step 1: Check 30% breakeven activation (occurs at most once, ratchets SL upward only)
  if (!breakevenActivated && ltp.gte(currentState.breakevenTriggerPrice)) {
    breakevenActivated = true;
    breakevenJustActivated = true;
    activeStopLoss = Decimal.max(activeStopLoss, currentState.entryPrice);
  }

  // Invariant guard: once breakeven is active, SL can never fall below entryPrice
  if (breakevenActivated && activeStopLoss.lt(currentState.entryPrice)) {
    activeStopLoss = currentState.entryPrice;
  }

  const nextState: OptionStopLossState = {
    ...currentState,
    activeStopLoss,
    breakevenActivated,
  };

  // Step 2: Check stop-loss hit on actual option premium
  if (ltp.lte(activeStopLoss)) {
    return {
      nextState,
      breakevenJustActivated,
      exitTriggered: true,
      exitReason: breakevenActivated ? 'BREAKEVEN_STOP_LOSS' : 'INITIAL_STOP_LOSS',
    };
  }

  return {
    nextState,
    breakevenJustActivated,
    exitTriggered: false,
    exitReason: null,
  };
}
