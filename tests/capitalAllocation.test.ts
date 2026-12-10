import { describe, expect, it } from 'vitest';
import {
  calculateAllocatedCapital,
  evaluateCapitalAllocation,
  FIXED_LOTS_BLOCKED_MESSAGE,
  validateAdditionalFillBudget,
} from '../src/services/capital/capitalAllocationEngine.js';

describe('Capital Allocation Engine — FIXED LOTS, FIXED PREMIUM & Precision Tests', () => {
  const STARTING_CAPITAL = '500000'; // ₹5,00,000

  describe('FIXED LOTS Mode', () => {
    it('buys EXACTLY 5 lots when 5 lots + charges fit within 20% allocation (₹1,00,000) and leaves remainder untouched', () => {
      const res = evaluateCapitalAllocation({
        allocationMode: 'FIXED_LOTS',
        startingCapital: STARTING_CAPITAL,
        availableFunds: STARTING_CAPITAL,
        capitalPercentage: '20',
        fixedLots: 5,
        optionPremium: '500', // 5 * 20 * 500 = ₹50,000 + charges << ₹1,00,000
        lotSize: 20,
      });

      expect(res.allowed).toBe(true);
      expect(res.validationStatus).toBe('ALLOCATION_VALID');
      expect(res.allocatedCapital.toFixed(2)).toBe('100000.00');
      expect(res.approvedLots).toBe(5);
      expect(res.approvedQuantity).toBe(100);
      expect(res.estimatedTotalCost.lte(res.allocatedCapital)).toBe(true);
      expect(res.remainingAllocatedCapital.gt(0)).toBe(true);
      // Remaining starting capital stays untouched
      expect(res.remainingStartingCapital.toFixed(2)).toBe(
        res.startingCapital.minus(res.estimatedTotalCost).toFixed(2)
      );
    });

    it('BLOCKS trade when 5 lots exceed ₹1,00,000 allocation — NEVER silently buys 4 or 6 lots', () => {
      const res = evaluateCapitalAllocation({
        allocationMode: 'FIXED_LOTS',
        startingCapital: STARTING_CAPITAL,
        availableFunds: STARTING_CAPITAL,
        capitalPercentage: '20',
        fixedLots: 5,
        optionPremium: '1050', // 5 * 20 * 1050 = ₹1,05,000 > ₹1,00,000
        lotSize: 20,
      });

      expect(res.allowed).toBe(false);
      expect(res.validationStatus).toBe('INSUFFICIENT_CAPITAL');
      expect(res.approvedLots).toBe(0); // NEVER 4 or 6!
      expect(res.approvedQuantity).toBe(0);
      expect(res.rejectionReason).toBe(FIXED_LOTS_BLOCKED_MESSAGE);
      expect(res.remainingStartingCapital.toFixed(2)).toBe('500000.00');
    });

    it('blocks when exact 5 lots equal ₹1,00,000 raw premium but charges push total over ₹1,00,000', () => {
      const res = evaluateCapitalAllocation({
        allocationMode: 'FIXED_LOTS',
        startingCapital: STARTING_CAPITAL,
        availableFunds: STARTING_CAPITAL,
        capitalPercentage: '20',
        fixedLots: 5,
        optionPremium: '1000', // 5 * 20 * 1000 = ₹1,00,000 + charges > ₹1,00,000
        lotSize: 20,
      });

      expect(res.allowed).toBe(false);
      expect(res.approvedLots).toBe(0);
      expect(res.rejectionReason).toBe(FIXED_LOTS_BLOCKED_MESSAGE);
    });
  });

  describe('FIXED PREMIUM Mode', () => {
    it('calculates max affordable whole lots within ₹1,00,000 including charges, never rounds upward, never exceeds ₹1,00,000', () => {
      // ₹200 * 20 = ₹4,000/lot. 25 lots = ₹1,00,000 raw + charges > ₹1,00,000 -> MUST choose 24 lots!
      const res = evaluateCapitalAllocation({
        allocationMode: 'FIXED_PREMIUM',
        startingCapital: STARTING_CAPITAL,
        availableFunds: STARTING_CAPITAL,
        capitalPercentage: '20',
        optionPremium: '200',
        lotSize: 20,
      });

      expect(res.allowed).toBe(true);
      expect(res.validationStatus).toBe('ALLOCATION_VALID');
      expect(res.approvedLots).toBe(24);
      expect(res.approvedQuantity).toBe(480);
      expect(res.estimatedTotalCost.lte('100000')).toBe(true);
      expect(res.remainingAllocatedCapital.gt(0)).toBe(true);
    });

    it('recalculates affordable whole lots accurately when option premium changes', () => {
      const at250 = evaluateCapitalAllocation({
        allocationMode: 'FIXED_PREMIUM',
        startingCapital: STARTING_CAPITAL,
        availableFunds: STARTING_CAPITAL,
        capitalPercentage: '20',
        optionPremium: '250', // ₹5,000/lot -> 20 lots = ₹1,00,000 + charges > cap -> 19 lots
        lotSize: 20,
      });
      expect(at250.approvedLots).toBe(19);
      expect(at250.estimatedTotalCost.lte('100000')).toBe(true);

      const at333 = evaluateCapitalAllocation({
        allocationMode: 'FIXED_PREMIUM',
        startingCapital: STARTING_CAPITAL,
        availableFunds: STARTING_CAPITAL,
        capitalPercentage: '20',
        optionPremium: '333.35',
        lotSize: 20,
      });
      expect(at333.allowed).toBe(true);
      expect(Number.isInteger(at333.approvedLots)).toBe(true);
      expect(at333.estimatedTotalCost.lte('100000')).toBe(true);
    });

    it('blocks trade if even 1 lot cannot be afforded within allocation', () => {
      const res = evaluateCapitalAllocation({
        allocationMode: 'FIXED_PREMIUM',
        startingCapital: '50000',
        availableFunds: '50000',
        capitalPercentage: '10', // ₹5,000 allocation
        optionPremium: '300', // 1 lot = ₹6,000 > ₹5,000
        lotSize: 20,
      });

      expect(res.allowed).toBe(false);
      expect(res.validationStatus).toBe('INSUFFICIENT_CAPITAL');
      expect(res.approvedLots).toBe(0);
      expect(res.approvedQuantity).toBe(0);
    });
  });

  describe('Precision, Charges, Tick Rounding, Available Funds & Partial Fill Budget Tests', () => {
    it('handles decimal premiums, fractional currency, different lot sizes, and conservative tick-size rounding', () => {
      const allocated = calculateAllocatedCapital('500000.75', '12.5');
      expect(allocated.toFixed(4)).toBe('62500.0937');

      const res = evaluateCapitalAllocation({
        allocationMode: 'FIXED_PREMIUM',
        startingCapital: '500000.75',
        availableFunds: '500000.75',
        capitalPercentage: '12.5',
        optionPremium: '214.37', // rounds UP to 214.40 with 0.05 tick size
        lotSize: 15,
        tickSize: '0.05',
      });

      expect(res.allowed).toBe(true);
      expect(res.optionPremium?.toFixed(2)).toBe('214.40');
      expect(res.estimatedCharges.gt(0)).toBe(true);
      expect(res.estimatedTotalCost.lte(res.allocatedCapital)).toBe(true);
    });

    it('respects lower availableFunds if broker funds drop below allocated capital before order execution', () => {
      const res = evaluateCapitalAllocation({
        allocationMode: 'FIXED_PREMIUM',
        startingCapital: STARTING_CAPITAL,
        availableFunds: '30000', // dropped below ₹1,00,000 allocation
        capitalPercentage: '20',
        optionPremium: '200', // ₹4,000/lot -> max 7 lots within ₹30,000
        lotSize: 20,
      });

      expect(res.allowed).toBe(true);
      expect(res.approvedLots).toBe(7);
      expect(res.estimatedTotalCost.lte('30000')).toBe(true);
      expect(res.estimatedTotalCost.lte('100000')).toBe(true);
    });

    it('prevents partial-fill retries or price movement from exceeding original allocation', () => {
      // Original allocation ₹1,00,000; already committed ₹75,000; remaining fill at higher price would cost ₹30,000
      const over = validateAdditionalFillBudget({
        allocatedCapital: '100000',
        alreadyCommittedCost: '75000',
        additionalFillPrice: '300',
        additionalQuantity: 100, // ₹30,000
        additionalCharges: '50',
      });
      expect(over.allowed).toBe(false);
      expect(over.projectedTotalCost.gt('100000')).toBe(true);

      const within = validateAdditionalFillBudget({
        allocatedCapital: '100000',
        alreadyCommittedCost: '75000',
        additionalFillPrice: '240',
        additionalQuantity: 100, // ₹24,000
        additionalCharges: '50',
      });
      expect(within.allowed).toBe(true);
      expect(within.projectedTotalCost.lte('100000')).toBe(true);
    });

    it('rejects missing allocation mode or unavailable broker funds', () => {
      const noMode = evaluateCapitalAllocation({
        allocationMode: null,
        startingCapital: STARTING_CAPITAL,
        availableFunds: STARTING_CAPITAL,
        capitalPercentage: '20',
        optionPremium: '200',
        lotSize: 20,
      });
      expect(noMode.allowed).toBe(false);
      expect(noMode.validationStatus).toBe('ALLOCATION_MODE_NOT_SELECTED');

      const noFunds = evaluateCapitalAllocation({
        allocationMode: 'FIXED_PREMIUM',
        startingCapital: null,
        availableFunds: null,
        capitalPercentage: '20',
        optionPremium: '200',
        lotSize: 20,
      });
      expect(noFunds.allowed).toBe(false);
      expect(noFunds.validationStatus).toBe('BROKER_FUNDS_UNAVAILABLE');
    });
  });
});
