import { AllocationMode, AllocationValidationStatus } from '@prisma/client';
import { Decimal, roundToTickSize } from '../../utils/decimal.js';

export const FIXED_LOTS_BLOCKED_MESSAGE =
  'TRADE BLOCKED: The configured number of lots exceeds the capital allocation limit. Reduce the lot count or increase the permitted allocation.';

export interface DetailedChargesBreakdown {
  brokerage: Decimal;
  exchangeCharges: Decimal;
  sebiCharges: Decimal;
  stampDuty: Decimal;
  stt: Decimal;
  gst: Decimal;
  taxes: Decimal; // STT + GST
  otherCharges: Decimal; // SEBI + Stamp duty
  totalCharges: Decimal;
}

/**
 * Estimates entry BUY-side statutory & brokerage charges for BFO options using exact Decimal math.
 * Used for conservative pre-trade affordability checks so total spending never exceeds the ceiling.
 */
export function estimateEntryBuyCharges(params: {
  optionPremium: Decimal.Value;
  quantity: number;
  brokeragePerOrder?: Decimal.Value;
}): DetailedChargesBreakdown {
  const premium = new Decimal(params.optionPremium);
  const qty = new Decimal(params.quantity);
  const buyTurnover = premium.mul(qty);

  const brokerage = new Decimal(params.brokeragePerOrder ?? '20');
  const exchangeCharges = buyTurnover.mul('0.000325'); // BSE options txn ~0.0325%
  const sebiCharges = buyTurnover.mul('0.000001'); // ₹10 per crore
  const stampDuty = buyTurnover.mul('0.00003'); // 0.003% on buy side
  const stt = new Decimal(0); // STT applies on sell side for options
  const gst = brokerage.plus(exchangeCharges).plus(sebiCharges).mul('0.18');

  const taxes = stt.plus(gst).toDecimalPlaces(4);
  const otherCharges = sebiCharges.plus(stampDuty).toDecimalPlaces(4);
  const totalCharges = brokerage.plus(exchangeCharges).plus(taxes).plus(otherCharges).toDecimalPlaces(4);

  return {
    brokerage: brokerage.toDecimalPlaces(4),
    exchangeCharges: exchangeCharges.toDecimalPlaces(4),
    sebiCharges: sebiCharges.toDecimalPlaces(4),
    stampDuty: stampDuty.toDecimalPlaces(4),
    stt: stt.toDecimalPlaces(4),
    gst: gst.toDecimalPlaces(4),
    taxes,
    otherCharges,
    totalCharges,
  };
}

/**
 * Estimates full round-trip (BUY + SELL) brokerage and statutory charges for completed trades.
 */
export function estimateRoundTripDetailedCharges(params: {
  buyPrice: Decimal.Value;
  sellPrice: Decimal.Value;
  quantity: number;
  brokeragePerOrder?: Decimal.Value;
}): DetailedChargesBreakdown {
  const buyTurnover = new Decimal(params.buyPrice).mul(params.quantity);
  const sellTurnover = new Decimal(params.sellPrice).mul(params.quantity);
  const totalTurnover = buyTurnover.plus(sellTurnover);

  const brokerage = new Decimal(params.brokeragePerOrder ?? '20').mul(2);
  const exchangeCharges = totalTurnover.mul('0.000325');
  const sebiCharges = totalTurnover.mul('0.000001');
  const stampDuty = buyTurnover.mul('0.00003');
  const stt = sellTurnover.mul('0.001'); // 0.1% on sell premium value
  const gst = brokerage.plus(exchangeCharges).plus(sebiCharges).mul('0.18');

  const taxes = stt.plus(gst).toDecimalPlaces(2);
  const otherCharges = sebiCharges.plus(stampDuty).toDecimalPlaces(2);
  const totalCharges = brokerage.plus(exchangeCharges).plus(taxes).plus(otherCharges).toDecimalPlaces(2);

  return {
    brokerage: brokerage.toDecimalPlaces(2),
    exchangeCharges: exchangeCharges.toDecimalPlaces(2),
    sebiCharges: sebiCharges.toDecimalPlaces(2),
    stampDuty: stampDuty.toDecimalPlaces(2),
    stt: stt.toDecimalPlaces(2),
    gst: gst.toDecimalPlaces(2),
    taxes,
    otherCharges,
    totalCharges,
  };
}

/**
 * Exact formula: Allocated Capital = Starting Capital * (Capital Percentage / 100)
 */
export function calculateAllocatedCapital(
  startingCapital: Decimal.Value,
  capitalPercentage: Decimal.Value
): Decimal {
  const start = new Decimal(startingCapital);
  const pct = new Decimal(capitalPercentage);
  if (start.lte(0) || pct.lte(0) || pct.gt(100)) {
    return new Decimal(0);
  }
  return start.mul(pct).div(100).toDecimalPlaces(4, Decimal.ROUND_DOWN);
}

export interface CapitalAllocationInput {
  allocationMode: AllocationMode | null | undefined;
  startingCapital: Decimal.Value | null | undefined;
  availableFunds: Decimal.Value | null | undefined;
  capitalPercentage: Decimal.Value | null | undefined;
  fixedLots?: number | null;
  optionPremium: Decimal.Value | null | undefined;
  lotSize: number | null | undefined;
  tickSize?: Decimal.Value | null;
  brokeragePerOrder?: Decimal.Value;
  brokerMarginEstimate?: Decimal.Value | null; // Optional conservative broker margin check
}

export interface CapitalAllocationResult {
  allowed: boolean;
  validationStatus: AllocationValidationStatus;
  rejectionReason: string | null;
  allocationMode: AllocationMode | null;
  startingCapital: Decimal;
  availableFunds: Decimal;
  capitalPercentage: Decimal;
  allocatedCapital: Decimal;
  effectiveSpendingCeiling: Decimal;
  optionPremium: Decimal | null;
  lotSize: number | null;
  costPerLot: Decimal | null;
  requestedLots: number;
  approvedLots: number;
  approvedQuantity: number;
  estimatedOrderValue: Decimal;
  estimatedCharges: Decimal;
  estimatedTotalCost: Decimal;
  remainingAllocatedCapital: Decimal;
  remainingStartingCapital: Decimal;
  chargesBreakdown: DetailedChargesBreakdown | null;
}

/**
 * Precise Capital Allocation & Validation Engine.
 * Enforces:
 * - FIXED_LOTS: Exact user-configured lot count or BLOCK (never reduces or increases lots).
 * - FIXED_PREMIUM: Maximum affordable whole-lot count within min(allocatedCapital, availableFunds),
 *   strictly including charges, never rounding upward, never exceeding allocation.
 */
export function evaluateCapitalAllocation(input: CapitalAllocationInput): CapitalAllocationResult {
  const zero = new Decimal(0);

  if (!input.allocationMode) {
    return {
      allowed: false,
      validationStatus: 'ALLOCATION_MODE_NOT_SELECTED',
      rejectionReason: 'Allocation mode (FIXED LOTS or FIXED PREMIUM) must be selected and saved before starting.',
      allocationMode: null,
      startingCapital: zero,
      availableFunds: zero,
      capitalPercentage: zero,
      allocatedCapital: zero,
      effectiveSpendingCeiling: zero,
      optionPremium: null,
      lotSize: null,
      costPerLot: null,
      requestedLots: 0,
      approvedLots: 0,
      approvedQuantity: 0,
      estimatedOrderValue: zero,
      estimatedCharges: zero,
      estimatedTotalCost: zero,
      remainingAllocatedCapital: zero,
      remainingStartingCapital: zero,
      chargesBreakdown: null,
    };
  }

  if (
    input.startingCapital === null ||
    input.startingCapital === undefined ||
    input.availableFunds === null ||
    input.availableFunds === undefined
  ) {
    return {
      allowed: false,
      validationStatus: 'BROKER_FUNDS_UNAVAILABLE',
      rejectionReason: 'Starting capital or broker available funds cannot be verified.',
      allocationMode: input.allocationMode,
      startingCapital: zero,
      availableFunds: zero,
      capitalPercentage: input.capitalPercentage ? new Decimal(input.capitalPercentage) : zero,
      allocatedCapital: zero,
      effectiveSpendingCeiling: zero,
      optionPremium: input.optionPremium ? new Decimal(input.optionPremium) : null,
      lotSize: input.lotSize ?? null,
      costPerLot: null,
      requestedLots: input.fixedLots ?? 0,
      approvedLots: 0,
      approvedQuantity: 0,
      estimatedOrderValue: zero,
      estimatedCharges: zero,
      estimatedTotalCost: zero,
      remainingAllocatedCapital: zero,
      remainingStartingCapital: zero,
      chargesBreakdown: null,
    };
  }

  const startingCapital = new Decimal(input.startingCapital);
  const availableFunds = new Decimal(input.availableFunds);
  const capitalPercentage = input.capitalPercentage ? new Decimal(input.capitalPercentage) : zero;

  if (startingCapital.lte(0) || availableFunds.lt(0)) {
    return {
      allowed: false,
      validationStatus: 'BROKER_FUNDS_UNAVAILABLE',
      rejectionReason: 'Verified starting capital must be positive and available funds non-negative.',
      allocationMode: input.allocationMode,
      startingCapital,
      availableFunds,
      capitalPercentage,
      allocatedCapital: zero,
      effectiveSpendingCeiling: zero,
      optionPremium: input.optionPremium ? new Decimal(input.optionPremium) : null,
      lotSize: input.lotSize ?? null,
      costPerLot: null,
      requestedLots: input.fixedLots ?? 0,
      approvedLots: 0,
      approvedQuantity: 0,
      estimatedOrderValue: zero,
      estimatedCharges: zero,
      estimatedTotalCost: zero,
      remainingAllocatedCapital: zero,
      remainingStartingCapital: startingCapital,
      chargesBreakdown: null,
    };
  }

  if (capitalPercentage.lte(0) || capitalPercentage.gt(100)) {
    return {
      allowed: false,
      validationStatus: 'INSUFFICIENT_CAPITAL',
      rejectionReason: 'Capital Used Per Trade (%) must be strictly greater than 0 and at most 100.',
      allocationMode: input.allocationMode,
      startingCapital,
      availableFunds,
      capitalPercentage,
      allocatedCapital: zero,
      effectiveSpendingCeiling: zero,
      optionPremium: input.optionPremium ? new Decimal(input.optionPremium) : null,
      lotSize: input.lotSize ?? null,
      costPerLot: null,
      requestedLots: input.fixedLots ?? 0,
      approvedLots: 0,
      approvedQuantity: 0,
      estimatedOrderValue: zero,
      estimatedCharges: zero,
      estimatedTotalCost: zero,
      remainingAllocatedCapital: zero,
      remainingStartingCapital: startingCapital,
      chargesBreakdown: null,
    };
  }

  const allocatedCapital = calculateAllocatedCapital(startingCapital, capitalPercentage);
  const effectiveSpendingCeiling = Decimal.min(allocatedCapital, availableFunds);

  if (input.allocationMode === 'FIXED_LOTS') {
    if (
      input.fixedLots === null ||
      input.fixedLots === undefined ||
      !Number.isInteger(input.fixedLots) ||
      input.fixedLots <= 0
    ) {
      return {
        allowed: false,
        validationStatus: 'INVALID_LOT_COUNT',
        rejectionReason: 'Number of Lots must be a positive whole integer in FIXED LOTS mode.',
        allocationMode: input.allocationMode,
        startingCapital,
        availableFunds,
        capitalPercentage,
        allocatedCapital,
        effectiveSpendingCeiling,
        optionPremium: input.optionPremium ? new Decimal(input.optionPremium) : null,
        lotSize: input.lotSize ?? null,
        costPerLot: null,
        requestedLots: input.fixedLots ?? 0,
        approvedLots: 0,
        approvedQuantity: 0,
        estimatedOrderValue: zero,
        estimatedCharges: zero,
        estimatedTotalCost: zero,
        remainingAllocatedCapital: allocatedCapital,
        remainingStartingCapital: startingCapital,
        chargesBreakdown: null,
      };
    }
  }

  if (
    !input.lotSize ||
    !Number.isInteger(input.lotSize) ||
    input.lotSize <= 0 ||
    input.optionPremium === null ||
    input.optionPremium === undefined ||
    new Decimal(input.optionPremium).lte(0)
  ) {
    return {
      allowed: false,
      validationStatus: 'CONTRACT_INFORMATION_UNAVAILABLE',
      rejectionReason: 'Verified option contract lot size and live option premium are required to validate affordability.',
      allocationMode: input.allocationMode,
      startingCapital,
      availableFunds,
      capitalPercentage,
      allocatedCapital,
      effectiveSpendingCeiling,
      optionPremium: input.optionPremium ? new Decimal(input.optionPremium) : null,
      lotSize: input.lotSize ?? null,
      costPerLot: null,
      requestedLots: input.fixedLots ?? 0,
      approvedLots: 0,
      approvedQuantity: 0,
      estimatedOrderValue: zero,
      estimatedCharges: zero,
      estimatedTotalCost: zero,
      remainingAllocatedCapital: allocatedCapital,
      remainingStartingCapital: startingCapital,
      chargesBreakdown: null,
    };
  }

  const rawPremium = new Decimal(input.optionPremium);
  const optionPremium =
    input.tickSize && new Decimal(input.tickSize).gt(0)
      ? roundToTickSize(rawPremium, input.tickSize, 'UP')
      : rawPremium;
  const lotSize = input.lotSize;
  const costPerLot = optionPremium.mul(lotSize);

  const computeTotalForLots = (lots: number) => {
    const qty = lots * lotSize;
    const orderVal = optionPremium.mul(qty);
    const charges = estimateEntryBuyCharges({
      optionPremium,
      quantity: qty,
      brokeragePerOrder: input.brokeragePerOrder,
    });
    let total = orderVal.plus(charges.totalCharges);
    if (input.brokerMarginEstimate && new Decimal(input.brokerMarginEstimate).gt(total)) {
      total = new Decimal(input.brokerMarginEstimate);
    }
    return { qty, orderVal, charges, total };
  };

  // =========================================================================
  // MODE 1: FIXED LOTS — Exact configured lot count or BLOCK
  // =========================================================================
  if (input.allocationMode === 'FIXED_LOTS') {
    const exactLots = input.fixedLots!;
    const calc = computeTotalForLots(exactLots);

    const exceedsAllocation = calc.total.gt(allocatedCapital);
    const exceedsAvailable = calc.total.gt(availableFunds);

    if (exceedsAllocation || exceedsAvailable) {
      const reason = exceedsAllocation
        ? FIXED_LOTS_BLOCKED_MESSAGE
        : `TRADE BLOCKED: Required funds ₹${calc.total.toFixed(2)} for ${exactLots} lots exceed broker available funds ₹${availableFunds.toFixed(2)}.`;
      return {
        allowed: false,
        validationStatus: 'INSUFFICIENT_CAPITAL',
        rejectionReason: reason,
        allocationMode: input.allocationMode,
        startingCapital,
        availableFunds,
        capitalPercentage,
        allocatedCapital,
        effectiveSpendingCeiling,
        optionPremium,
        lotSize,
        costPerLot,
        requestedLots: exactLots,
        approvedLots: 0, // NEVER reduce to 4 or change to 6!
        approvedQuantity: 0,
        estimatedOrderValue: calc.orderVal,
        estimatedCharges: calc.charges.totalCharges,
        estimatedTotalCost: calc.total,
        remainingAllocatedCapital: allocatedCapital,
        remainingStartingCapital: startingCapital,
        chargesBreakdown: calc.charges,
      };
    }

    return {
      allowed: true,
      validationStatus: 'ALLOCATION_VALID',
      rejectionReason: null,
      allocationMode: input.allocationMode,
      startingCapital,
      availableFunds,
      capitalPercentage,
      allocatedCapital,
      effectiveSpendingCeiling,
      optionPremium,
      lotSize,
      costPerLot,
      requestedLots: exactLots,
      approvedLots: exactLots,
      approvedQuantity: calc.qty,
      estimatedOrderValue: calc.orderVal,
      estimatedCharges: calc.charges.totalCharges,
      estimatedTotalCost: calc.total,
      remainingAllocatedCapital: allocatedCapital.minus(calc.total).toDecimalPlaces(4),
      remainingStartingCapital: startingCapital.minus(calc.total).toDecimalPlaces(4),
      chargesBreakdown: calc.charges,
    };
  }

  // =========================================================================
  // MODE 2: FIXED PREMIUM — Max affordable whole lots <= min(alloc, avail)
  // =========================================================================
  // Upper bound without charges: floor(effectiveSpendingCeiling / costPerLot)
  const rawMaxLots = effectiveSpendingCeiling.div(costPerLot).floor().toNumber();
  let bestLots = 0;

  if (rawMaxLots >= 1) {
    // Controlled binary search guaranteeing exact largest integer N where totalCost(N) <= ceiling
    let low = 1;
    let high = rawMaxLots;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const calc = computeTotalForLots(mid);
      if (calc.total.lte(allocatedCapital) && calc.total.lte(availableFunds)) {
        bestLots = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
  }

  if (bestLots < 1) {
    const oneLotCalc = computeTotalForLots(1);
    return {
      allowed: false,
      validationStatus: 'INSUFFICIENT_CAPITAL',
      rejectionReason: `TRADE BLOCKED: Even 1 lot (est. ₹${oneLotCalc.total.toFixed(2)} incl. charges) exceeds the available trade budget (₹${effectiveSpendingCeiling.toFixed(2)}).`,
      allocationMode: input.allocationMode,
      startingCapital,
      availableFunds,
      capitalPercentage,
      allocatedCapital,
      effectiveSpendingCeiling,
      optionPremium,
      lotSize,
      costPerLot,
      requestedLots: 0,
      approvedLots: 0,
      approvedQuantity: 0,
      estimatedOrderValue: zero,
      estimatedCharges: zero,
      estimatedTotalCost: zero,
      remainingAllocatedCapital: allocatedCapital,
      remainingStartingCapital: startingCapital,
      chargesBreakdown: null,
    };
  }

  const finalCalc = computeTotalForLots(bestLots);

  // Final safety invariant: strictly assert total <= allocatedCapital AND total <= availableFunds
  if (finalCalc.total.gt(allocatedCapital) || finalCalc.total.gt(availableFunds)) {
    throw new Error('Capital allocation invariant violated: computed total cost exceeded ceiling.');
  }

  return {
    allowed: true,
    validationStatus: 'ALLOCATION_VALID',
    rejectionReason: null,
    allocationMode: input.allocationMode,
    startingCapital,
    availableFunds,
    capitalPercentage,
    allocatedCapital,
    effectiveSpendingCeiling,
    optionPremium,
    lotSize,
    costPerLot,
    requestedLots: bestLots,
    approvedLots: bestLots,
    approvedQuantity: finalCalc.qty,
    estimatedOrderValue: finalCalc.orderVal,
    estimatedCharges: finalCalc.charges.totalCharges,
    estimatedTotalCost: finalCalc.total,
    remainingAllocatedCapital: allocatedCapital.minus(finalCalc.total).toDecimalPlaces(4),
    remainingStartingCapital: startingCapital.minus(finalCalc.total).toDecimalPlaces(4),
    chargesBreakdown: finalCalc.charges,
  };
}

/**
 * Validates whether an additional fill or retry fits inside the original capital allocation ceiling.
 */
export function validateAdditionalFillBudget(params: {
  allocatedCapital: Decimal.Value;
  alreadyCommittedCost: Decimal.Value;
  additionalFillPrice: Decimal.Value;
  additionalQuantity: number;
  additionalCharges?: Decimal.Value;
}): { allowed: boolean; projectedTotalCost: Decimal; remainingBudget: Decimal } {
  const alloc = new Decimal(params.allocatedCapital);
  const committed = new Decimal(params.alreadyCommittedCost);
  const addCost = new Decimal(params.additionalFillPrice)
    .mul(params.additionalQuantity)
    .plus(params.additionalCharges ?? 0);
  const projectedTotalCost = committed.plus(addCost);
  const remainingBudget = alloc.minus(projectedTotalCost);
  return {
    allowed: projectedTotalCost.lte(alloc),
    projectedTotalCost,
    remainingBudget,
  };
}
