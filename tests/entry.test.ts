import { describe, expect, it } from 'vitest';
import { evaluateEntryRisk } from '../src/services/execution/riskManager.js';
import {
  selectNearestEligibleWeeklyExpiry,
  validateOptionContract,
  VerifiedOptionContract,
} from '../src/services/market/instrumentMaster.js';
import { calculateSensexAtmStrike, calculateWeightedAveragePrice, Decimal } from '../src/utils/decimal.js';

function makeContract(overrides: Partial<VerifiedOptionContract> = {}): VerifiedOptionContract {
  return {
    underlying: 'SENSEX',
    exchange: 'BFO',
    token: '844001',
    tradingSymbol: 'SENSEX26D1284400CE',
    optionType: 'CE',
    strike: 84400,
    expiryDate: '2026-12-12',
    isWeekly: true,
    lotSize: 20,
    tickSize: new Decimal('0.05'),
    isEnabled: true,
    verifiedAt: new Date(),
    ...overrides,
  };
}

describe('Entry & Contract Selection Tests', () => {
  it('calculates nearest 100-point ATM strike accurately', () => {
    expect(calculateSensexAtmStrike('84420')).toBe(84400);
    expect(calculateSensexAtmStrike('84450')).toBe(84500);
    expect(calculateSensexAtmStrike('83580')).toBe(83600);
    expect(calculateSensexAtmStrike('83549.99')).toBe(83500);
  });

  it('selects nearest eligible weekly expiry and excludes expired contracts', () => {
    const contracts = [
      makeContract({ expiryDate: '2026-12-05', token: '1' }), // expired
      makeContract({ expiryDate: '2026-12-19', token: '3' }), // next week
      makeContract({ expiryDate: '2026-12-12', token: '2' }), // nearest eligible
    ];
    expect(selectNearestEligibleWeeklyExpiry(contracts, '2026-12-10')).toBe('2026-12-12');
  });

  it('validates correct CE/PE contract and blocks invalid or mismatched contracts', () => {
    const validCe = makeContract();
    const ok = validateOptionContract(validCe, {
      optionType: 'CE',
      strike: 84400,
      expiryDate: '2026-12-12',
      todayIst: '2026-12-10',
    });
    expect(ok.valid).toBe(true);
    expect(ok.lotSizeDiscrepancy).toBe(false);

    // Wrong option type (PE expected, CE provided)
    const wrongType = validateOptionContract(validCe, {
      optionType: 'PE',
      strike: 84400,
      expiryDate: '2026-12-12',
      todayIst: '2026-12-10',
    });
    expect(wrongType.valid).toBe(false);

    // Invalid exchange / disabled contract
    const invalidContract = makeContract({ exchange: 'NFO', isEnabled: false });
    const blocked = validateOptionContract(invalidContract, {
      optionType: 'CE',
      strike: 84400,
      expiryDate: '2026-12-12',
      todayIst: '2026-12-10',
    });
    expect(blocked.valid).toBe(false);
    expect(blocked.errors.length).toBeGreaterThanOrEqual(2);
  });

  it('blocks order when broker lot size differs from 20 and user has not confirmed it', () => {
    const changedLotContract = makeContract({ lotSize: 10 });
    const risk = evaluateEntryRisk({
      config: {
        tradingMode: 'PAPER',
        parityPolicyConfirmed: true,
        lotSizeConfirmed: false,
        confirmedLotSize: null,
        numberOfLots: 1,
        maxQuantityLimit: 200,
        maxDailyLossLimit: new Decimal('10000'),
        maxOrderValueLimit: new Decimal('250000'),
        newEntriesEnabled: true,
        emergencyStopActive: false,
      },
      contract: changedLotContract,
      estimatedOptionPrice: new Decimal('300'),
      brokerAuthenticated: true,
      bfoEnabled: true,
      marketDataHealthy: true,
      dailyLocked: false,
      reconciliationRequired: false,
      hasOpenPositionOrPendingOrder: false,
      availableMargin: new Decimal('100000'),
      realizedDailyPnl: new Decimal('0'),
    });

    expect(risk.allowed).toBe(false);
    expect(risk.reasons.some((r) => r.includes('Lot size discrepancy'))).toBe(true);
  });

  it('calculates exact weighted-average entry price and filled quantity for partial fills', () => {
    const res = calculateWeightedAveragePrice([
      { quantity: 10, price: '295.00' },
      { quantity: 10, price: '305.00' },
    ]);
    expect(res.totalQty).toBe(20);
    expect(res.weightedAvgPrice.toFixed(2)).toBe('300.00');

    const partial = calculateWeightedAveragePrice([
      { quantity: 10, price: '298.50' },
      { quantity: 5, price: '301.50' },
    ]);
    expect(partial.totalQty).toBe(15);
    expect(partial.weightedAvgPrice.toFixed(2)).toBe('299.50');
  });
});
