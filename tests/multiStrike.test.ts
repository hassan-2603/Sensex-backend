import { describe, expect, it } from 'vitest';
import { VerifiedOptionContract } from '../src/services/market/instrumentMaster.js';
import {
  ALLOWED_STRIKE_COUNTS,
  AllowedStrikeCount,
  calculateMultiStrikeAllocation,
  selectMultiStrikeContracts,
  splitByFreezeQuantity,
} from '../src/services/multistrike/multiStrikeEngine.js';
import { Decimal } from '../src/utils/decimal.js';

function makeChain(
  direction: 'CE' | 'PE',
  centerStrike: number,
  step: number,
  countEachSide: number,
  expiry = '2026-12-17',
  lotSize = 20
): VerifiedOptionContract[] {
  const list: VerifiedOptionContract[] = [];
  for (let i = -countEachSide; i <= countEachSide; i++) {
    const strike = centerStrike + i * step;
    list.push({
      underlying: 'SENSEX',
      exchange: 'BFO',
      token: `${direction}_${strike}`,
      tradingSymbol: `SENSEX26D17${strike}${direction}`,
      optionType: direction,
      strike,
      expiryDate: expiry,
      isWeekly: true,
      lotSize,
      tickSize: new Decimal('0.05'),
      freezeQty: 1000,
      isEnabled: true,
      verifiedAt: new Date(),
    });
  }
  return list;
}

describe('Multi-Strike Capital Distribution — All 7 Configurations (1, 2, 3, 5, 7, 9, 11)', () => {
  const ceChain = makeChain('CE', 85000, 100, 8);
  const peChain = makeChain('PE', 85000, 100, 8);

  it('verifies exact CE and PE strike mapping across all 7 configurations (no duplicates, exact roles)', () => {
    const expectedOtm: Record<AllowedStrikeCount, number> = { 1: 0, 2: 1, 3: 1, 5: 2, 7: 3, 9: 4, 11: 5 };
    const expectedItm: Record<AllowedStrikeCount, number> = { 1: 0, 2: 0, 3: 1, 5: 2, 7: 3, 9: 4, 11: 5 };

    for (const count of ALLOWED_STRIKE_COUNTS) {
      // CE: OTM higher, ITM lower
      const ceSel = selectMultiStrikeContracts({
        contracts: ceChain,
        direction: 'CE',
        underlyingSpot: '85000',
        expiryDate: '2026-12-17',
        strikeCount: count,
      });
      expect(ceSel.valid).toBe(true);
      expect(ceSel.atmStrike).toBe(85000);
      expect(ceSel.legs.length).toBe(count);
      expect(ceSel.legs.filter((l) => l.role === 'ATM').length).toBe(1);
      expect(ceSel.legs.filter((l) => l.role === 'OTM').length).toBe(expectedOtm[count]);
      expect(ceSel.legs.filter((l) => l.role === 'ITM').length).toBe(expectedItm[count]);

      for (const leg of ceSel.legs) {
        if (leg.role === 'OTM') expect(leg.contract.strike).toBe(85000 + leg.offsetIndex * 100);
        if (leg.role === 'ITM') expect(leg.contract.strike).toBe(85000 - leg.offsetIndex * 100);
      }

      // PE: OTM lower, ITM higher
      const peSel = selectMultiStrikeContracts({
        contracts: peChain,
        direction: 'PE',
        underlyingSpot: '85000',
        expiryDate: '2026-12-17',
        strikeCount: count,
      });
      expect(peSel.valid).toBe(true);
      expect(peSel.legs.length).toBe(count);
      for (const leg of peSel.legs) {
        if (leg.role === 'OTM') expect(leg.contract.strike).toBe(85000 - leg.offsetIndex * 100);
        if (leg.role === 'ITM') expect(leg.contract.strike).toBe(85000 + leg.offsetIndex * 100);
      }
    }
  });

  it('works dynamically with non-100-point exchange strike intervals (never hardcodes 100)', () => {
    const fiftyStepChain = makeChain('CE', 85000, 50, 5);
    const sel = selectMultiStrikeContracts({
      contracts: fiftyStepChain,
      direction: 'CE',
      underlyingSpot: '85010',
      expiryDate: '2026-12-17',
      strikeCount: 5,
    });
    expect(sel.valid).toBe(true);
    expect(sel.legs.map((l) => l.contract.strike)).toEqual([85000, 85050, 85100, 84950, 84900]);
  });

  it('allocates EXACTLY equal rupee capital per option, calculates independent lots for different premiums, and splits by freeze qty', () => {
    const sel = selectMultiStrikeContracts({
      contracts: ceChain,
      direction: 'CE',
      underlyingSpot: '85000',
      expiryDate: '2026-12-17',
      strikeCount: 5,
    });
    expect(sel.valid).toBe(true);

    // ₹3,00,00,000 balance @ 100% across 5 strikes => exactly ₹60,00,000 per option
    const premiums = ['400', '300', '220', '520', '650'];
    const alloc = calculateMultiStrikeAllocation({
      accountBalance: '30000000',
      capitalPercentage: '100',
      strikeCount: 5,
      legs: sel.legs.map((leg, idx) => ({
        leg,
        livePremium: premiums[idx],
        quoteTimestamp: new Date(),
        freezeQuantity: 1000,
      })),
    });

    expect(alloc.allowed).toBe(true);
    expect(alloc.availableTradeCapital.toFixed(2)).toBe('30000000.00');
    expect(alloc.intendedCapitalPerOption.toFixed(2)).toBe('6000000.00');

    // Every single option has IDENTICAL intended capital = ₹60,00,000
    for (const l of alloc.legs) {
      expect(l.intendedCapital.toFixed(2)).toBe('6000000.00');
      expect(l.totalEstimatedLegDebit.lte(l.intendedCapital)).toBe(true);
      // Freeze quantity split verification: every child <= 1000 and sum == executableQuantity
      const childSum = l.childOrderQuantities.reduce((a, b) => a + b, 0);
      expect(childSum).toBe(l.executableQuantity);
      for (const q of l.childOrderQuantities) {
        expect(q).toBeLessThanOrEqual(1000);
        expect(q % l.lotSize).toBe(0);
      }
    }

    // Different premiums produce DIFFERENT lot counts (never forced equal lots!)
    const uniqueLots = new Set(alloc.legs.map((l) => l.executableLots));
    expect(uniqueLots.size).toBe(5);

    // Combined debit never exceeds available trade capital
    expect(alloc.totalEstimatedDebit.lte(alloc.availableTradeCapital)).toBe(true);
  });

  it('scales fully dynamically with arbitrary non-round balances and partial capital percentages (zero hardcoded amounts)', () => {
    const sel = selectMultiStrikeContracts({
      contracts: peChain,
      direction: 'PE',
      underlyingSpot: '85000',
      expiryDate: '2026-12-17',
      strikeCount: 7,
    });
    expect(sel.valid).toBe(true);

    const alloc = calculateMultiStrikeAllocation({
      accountBalance: '12345678.90',
      capitalPercentage: '37.5',
      strikeCount: 7,
      legs: sel.legs.map((leg, i) => ({
        leg,
        livePremium: String(250 + i * 35),
        quoteTimestamp: new Date(),
      })),
    });

    expect(alloc.allowed).toBe(true);
    expect(alloc.availableTradeCapital.toFixed(2)).toBe('4629629.59');
    expect(alloc.totalEstimatedDebit.lte(alloc.availableTradeCapital)).toBe(true);
    // Intended capital identical across all 7 legs
    const intendedSet = new Set(alloc.legs.map((l) => l.intendedCapital.toFixed(4)));
    expect(intendedSet.size).toBe(1);
  });

  it('blocks safely without redistributing capital when any leg cannot afford 1 lot, or quote is stale, or contract is missing', () => {
    const sel = selectMultiStrikeContracts({
      contracts: ceChain,
      direction: 'CE',
      underlyingSpot: '85000',
      expiryDate: '2026-12-17',
      strikeCount: 3,
    });

    // Insufficient capital for 1 lot on ITM leg (1 lot = ₹600 * 20 = ₹12,000, but per-option cap is ₹10,000)
    const tooSmall = calculateMultiStrikeAllocation({
      accountBalance: '30000',
      capitalPercentage: '100', // ₹10,000 per option
      strikeCount: 3,
      legs: [
        { leg: sel.legs[0], livePremium: '300', quoteTimestamp: new Date() },
        { leg: sel.legs[1], livePremium: '200', quoteTimestamp: new Date() },
        { leg: sel.legs[2], livePremium: '600', quoteTimestamp: new Date() }, // ₹12,000 > ₹10,000!
      ],
    });
    expect(tooSmall.allowed).toBe(false);
    expect(tooSmall.reason).toContain('Insufficient per-option capital');

    // Stale quote (> 15s old) -> blocked
    const staleTime = new Date(Date.now() - 60_000);
    const stale = calculateMultiStrikeAllocation({
      accountBalance: '1000000',
      capitalPercentage: '50',
      strikeCount: 3,
      legs: sel.legs.map((leg) => ({ leg, livePremium: '300', quoteTimestamp: staleTime })),
    });
    expect(stale.allowed).toBe(false);
    expect(stale.reason).toContain('Stale option premium');

    // Missing contracts for 11 strikes when chain only has 3 strikes each side -> blocked
    const tinyChain = makeChain('CE', 85000, 100, 2);
    const missing = selectMultiStrikeContracts({
      contracts: tinyChain,
      direction: 'CE',
      underlyingSpot: '85000',
      expiryDate: '2026-12-17',
      strikeCount: 11,
    });
    expect(missing.valid).toBe(false);
    expect(missing.reason).toContain('Missing required');
  });

  it('splits large quantities cleanly by exchange freeze quantity', () => {
    expect(splitByFreezeQuantity(2460, 20, 1000)).toEqual([1000, 1000, 460]);
    expect(splitByFreezeQuantity(1000, 20, 1000)).toEqual([1000]);
    expect(splitByFreezeQuantity(60, 20, 1000)).toEqual([60]);
  });
});
