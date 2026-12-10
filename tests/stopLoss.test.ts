import { describe, expect, it } from 'vitest';
import { computeInitialStopLossState, evaluateOptionPremiumTick } from '../src/services/strategy/stopLossEngine.js';

describe('Stop-Loss & Breakeven Tests — Actual Option Premium', () => {
  it('sets Initial SL = ₹150 and Breakeven Trigger = ₹390 for Entry ₹300', () => {
    const state = computeInitialStopLossState('300');
    expect(state.initialStopLoss.toFixed(2)).toBe('150.00');
    expect(state.activeStopLoss.toFixed(2)).toBe('150.00');
    expect(state.breakevenTriggerPrice.toFixed(2)).toBe('390.00');
    expect(state.breakevenActivated).toBe(false);
  });

  it('triggers INITIAL_STOP_LOSS exit when premium drops to ₹149', () => {
    const state = computeInitialStopLossState('300');
    const res = evaluateOptionPremiumTick(state, '149');
    expect(res.exitTriggered).toBe(true);
    expect(res.exitReason).toBe('INITIAL_STOP_LOSS');
  });

  it('does NOT activate breakeven at ₹389', () => {
    const state = computeInitialStopLossState('300');
    const res = evaluateOptionPremiumTick(state, '389');
    expect(res.breakevenJustActivated).toBe(false);
    expect(res.nextState.breakevenActivated).toBe(false);
    expect(res.nextState.activeStopLoss.toFixed(2)).toBe('150.00');
    expect(res.exitTriggered).toBe(false);
  });

  it('activates breakeven at ₹390 and moves active SL to ₹300', () => {
    const state = computeInitialStopLossState('300');
    const res = evaluateOptionPremiumTick(state, '390');
    expect(res.breakevenJustActivated).toBe(true);
    expect(res.nextState.breakevenActivated).toBe(true);
    expect(res.nextState.activeStopLoss.toFixed(2)).toBe('300.00');
    expect(res.exitTriggered).toBe(false);
  });

  it('triggers BREAKEVEN_STOP_LOSS exit when premium returns to ₹300 after activation', () => {
    const initial = computeInitialStopLossState('300');
    const afterBe = evaluateOptionPremiumTick(initial, '390').nextState;
    const atEntry = evaluateOptionPremiumTick(afterBe, '300');
    expect(atEntry.exitTriggered).toBe(true);
    expect(atEntry.exitReason).toBe('BREAKEVEN_STOP_LOSS');
  });

  it('keeps position open at ₹500 after breakeven activation (no fixed target)', () => {
    const initial = computeInitialStopLossState('300');
    const afterBe = evaluateOptionPremiumTick(initial, '390').nextState;
    const at500 = evaluateOptionPremiumTick(afterBe, '500');
    expect(at500.exitTriggered).toBe(false);
    expect(at500.breakevenJustActivated).toBe(false); // only activates once
    expect(at500.nextState.activeStopLoss.toFixed(2)).toBe('300.00');
  });

  it('never moves stop-loss backward after breakeven activation', () => {
    const initial = computeInitialStopLossState('300');
    const afterBe = evaluateOptionPremiumTick(initial, '400').nextState;
    const pullback = evaluateOptionPremiumTick(afterBe, '320');
    expect(pullback.exitTriggered).toBe(false);
    expect(pullback.nextState.breakevenActivated).toBe(true);
    expect(pullback.nextState.activeStopLoss.toFixed(2)).toBe('300.00');
  });
});
