import { describe, expect, it } from 'vitest';
import {
  estimateEntryBuyCharges,
  evaluateCapitalAllocation,
  FIXED_LOTS_BLOCKED_MESSAGE,
} from '../src/services/capital/capitalAllocationEngine.js';
import { Decimal, roundToTickSize } from '../src/utils/decimal.js';

describe('PART 3 EXTREME AUDIT — ₹10 CRORE Starting Capital (30% = ₹3 CRORE Ceiling)', () => {
  const TEN_CRORE = '100000000'; // ₹10,00,00,000
  const THREE_CRORE = new Decimal('30000000'); // ₹3,00,00,000
  const SEVEN_CRORE = new Decimal('70000000'); // ₹7,00,00,000

  describe('B. FIXED PREMIUM — 30% of ₹10 Crore across all 8 required premiums & multiple lot sizes', () => {
    const premiums = ['50', '100', '200', '300', '500', '750', '1000', '1500'];
    const lotSizes = [10, 15, 20];

    for (const lotSize of lotSizes) {
      for (const prem of premiums) {
        it(`lotSize=${lotSize}, premium=₹${prem}: maximizes whole lots, never rounds up, never exceeds ₹3 Cr, leaves ₹7 Cr untouched`, () => {
          const res = evaluateCapitalAllocation({
            allocationMode: 'FIXED_PREMIUM',
            startingCapital: TEN_CRORE,
            availableFunds: TEN_CRORE,
            capitalPercentage: '30',
            optionPremium: prem,
            lotSize,
            tickSize: '0.05',
          });

          expect(res.allowed).toBe(true);
          expect(res.allocatedCapital.eq(THREE_CRORE)).toBe(true);
          expect(res.approvedLots).toBeGreaterThan(0);
          expect(Number.isInteger(res.approvedLots)).toBe(true);
          expect(res.approvedQuantity).toBe(res.approvedLots * lotSize);

          // CRITICAL INVARIANT: Total debit including charges MUST be <= ₹3,00,00,000
          expect(res.estimatedTotalCost.lte(THREE_CRORE)).toBe(true);

          // Remaining starting capital MUST be >= ₹7,00,00,000 (the 70% unallocated stays untouched)
          expect(res.remainingStartingCapital.gte(SEVEN_CRORE)).toBe(true);

          // Optimality check: adding 1 more lot MUST exceed ₹3,00,00,000 (proves exact max whole lots)
          const plusOneQty = (res.approvedLots + 1) * lotSize;
          const plusOneVal = new Decimal(prem).mul(plusOneQty);
          const plusOneCharges = estimateEntryBuyCharges({ optionPremium: prem, quantity: plusOneQty }).totalCharges;
          expect(plusOneVal.plus(plusOneCharges).gt(THREE_CRORE)).toBe(true);

          // Verify hard maxAcceptableUnitPrice cap guarantees execution cannot breach ₹3 Cr
          const maxBudgetForUnits = res.effectiveSpendingCeiling.minus(res.estimatedCharges);
          const maxUnitPrice = roundToTickSize(maxBudgetForUnits.div(res.approvedQuantity), '0.05', 'DOWN');
          const worstCaseDebit = maxUnitPrice.mul(res.approvedQuantity).plus(res.estimatedCharges);
          expect(worstCaseDebit.lte(THREE_CRORE)).toBe(true);
        });
      }
    }
  });

  describe('C. FIXED LOTS — 30% of ₹10 Crore independent test (1, 2, 5, 10, 50, 100 lots)', () => {
    const lotCounts = [1, 2, 5, 10, 50, 100];

    for (const lots of lotCounts) {
      it(`buys EXACTLY ${lots} lot(s) without using remaining ₹3 Cr allocation to add more lots`, () => {
        const res = evaluateCapitalAllocation({
          allocationMode: 'FIXED_LOTS',
          startingCapital: TEN_CRORE,
          availableFunds: TEN_CRORE,
          capitalPercentage: '30',
          fixedLots: lots,
          optionPremium: '300',
          lotSize: 20,
        });

        expect(res.allowed).toBe(true);
        expect(res.approvedLots).toBe(lots);
        expect(res.approvedQuantity).toBe(lots * 20);
        expect(res.estimatedTotalCost.lte(THREE_CRORE)).toBe(true);
        expect(res.remainingStartingCapital.gte(SEVEN_CRORE)).toBe(true);
      });
    }

    it('blocks entire trade when configured FIXED LOTS exceed ₹3 Cr ceiling (never reduces quantity)', () => {
      // 6000 lots * 20 * ₹300 = ₹3,60,00,000 > ₹3,00,00,000
      const res = evaluateCapitalAllocation({
        allocationMode: 'FIXED_LOTS',
        startingCapital: TEN_CRORE,
        availableFunds: TEN_CRORE,
        capitalPercentage: '30',
        fixedLots: 6000,
        optionPremium: '300',
        lotSize: 20,
      });

      expect(res.allowed).toBe(false);
      expect(res.approvedLots).toBe(0);
      expect(res.rejectionReason).toBe(FIXED_LOTS_BLOCKED_MESSAGE);
    });
  });

  describe('D. Boundary & Adversarial Allocation Tests', () => {
    it('rejects capitalPercentage = 0, negative, and > 100', () => {
      for (const badPct of ['0', '-10', '100.01', '150']) {
        const res = evaluateCapitalAllocation({
          allocationMode: 'FIXED_PREMIUM',
          startingCapital: TEN_CRORE,
          availableFunds: TEN_CRORE,
          capitalPercentage: badPct,
          optionPremium: '200',
          lotSize: 20,
        });
        expect(res.allowed).toBe(false);
        expect(res.approvedLots).toBe(0);
      }
    });

    it('allows capitalPercentage = 100 while still respecting charges <= startingCapital', () => {
      const res = evaluateCapitalAllocation({
        allocationMode: 'FIXED_PREMIUM',
        startingCapital: '100000',
        availableFunds: '100000',
        capitalPercentage: '100',
        optionPremium: '200',
        lotSize: 20,
      });
      expect(res.allowed).toBe(true);
      expect(res.approvedLots).toBe(24);
      expect(res.estimatedTotalCost.lte('100000')).toBe(true);
    });

    it('rejects empty, zero, negative, and fractional fixed lots', () => {
      for (const badLots of [null, undefined, 0, -3, 2.5]) {
        const res = evaluateCapitalAllocation({
          allocationMode: 'FIXED_LOTS',
          startingCapital: TEN_CRORE,
          availableFunds: TEN_CRORE,
          capitalPercentage: '30',
          fixedLots: badLots as number | null | undefined,
          optionPremium: '200',
          lotSize: 20,
        });
        expect(res.allowed).toBe(false);
        expect(res.validationStatus).toBe('INVALID_LOT_COUNT');
      }
    });

    it('handles extremely large lot count, extremely small premium, and higher brokerage safely', () => {
      const huge = evaluateCapitalAllocation({
        allocationMode: 'FIXED_LOTS',
        startingCapital: TEN_CRORE,
        availableFunds: TEN_CRORE,
        capitalPercentage: '30',
        fixedLots: 1_000_000,
        optionPremium: '200',
        lotSize: 20,
      });
      expect(huge.allowed).toBe(false);
      expect(huge.approvedLots).toBe(0);

      const tinyPrem = evaluateCapitalAllocation({
        allocationMode: 'FIXED_PREMIUM',
        startingCapital: '10000',
        availableFunds: '10000',
        capitalPercentage: '30', // ₹3,000
        optionPremium: '0.05',
        lotSize: 20,
        brokeragePerOrder: '100', // higher brokerage
      });
      expect(tinyPrem.allowed).toBe(true);
      expect(tinyPrem.estimatedTotalCost.lte('3000')).toBe(true);
    });
  });
});
