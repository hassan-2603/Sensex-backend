import { OptionType } from '@prisma/client';
import { Decimal } from '../../utils/decimal.js';
import { estimateEntryBuyCharges } from '../capital/capitalAllocationEngine.js';
import { VerifiedOptionContract } from '../market/instrumentMaster.js';

export const ALLOWED_STRIKE_COUNTS = [1, 2, 3, 5, 7, 9, 11] as const;
export type AllowedStrikeCount = (typeof ALLOWED_STRIKE_COUNTS)[number];

export type StrikeRole = 'ATM' | 'OTM' | 'ITM';

export interface StrikePatternDefinition {
  strikeCount: AllowedStrikeCount;
  otmCount: number;
  itmCount: number;
  label: string;
}

export const STRIKE_PATTERNS: Record<AllowedStrikeCount, StrikePatternDefinition> = {
  1: { strikeCount: 1, otmCount: 0, itmCount: 0, label: '1 Strike (1 ATM)' },
  2: { strikeCount: 2, otmCount: 1, itmCount: 0, label: '2 Strikes (1 ATM, 1 OTM)' },
  3: { strikeCount: 3, otmCount: 1, itmCount: 1, label: '3 Strikes (1 ATM, 1 OTM, 1 ITM)' },
  5: { strikeCount: 5, otmCount: 2, itmCount: 2, label: '5 Strikes (1 ATM, 2 OTM, 2 ITM)' },
  7: { strikeCount: 7, otmCount: 3, itmCount: 3, label: '7 Strikes (1 ATM, 3 OTM, 3 ITM)' },
  9: { strikeCount: 9, otmCount: 4, itmCount: 4, label: '9 Strikes (1 ATM, 4 OTM, 4 ITM)' },
  11: { strikeCount: 11, otmCount: 5, itmCount: 5, label: '11 Strikes (1 ATM, 5 OTM, 5 ITM)' },
};

export const DEFAULT_BFO_SENSEX_FREEZE_QTY = 1000;

export function isAllowedStrikeCount(count: number): count is AllowedStrikeCount {
  return (ALLOWED_STRIKE_COUNTS as readonly number[]).includes(count);
}

export interface SelectedStrikeLeg {
  role: StrikeRole;
  offsetIndex: number; // 0 for ATM, 1..5 for OTM/ITM
  roleLabel: string; // e.g. "ATM", "OTM 1", "ITM 2"
  contract: VerifiedOptionContract;
}

export interface StrikeSelectionResult {
  valid: boolean;
  reason?: string;
  atmStrike: number | null;
  legs: SelectedStrikeLeg[];
}

/**
 * Dynamically selects consecutive available exchange strikes around ATM for CE or PE.
 * Never hardcodes a strike interval (uses actual verified contracts from instrument master).
 * - CE: OTM = higher strikes, ITM = lower strikes
 * - PE: OTM = lower strikes, ITM = higher strikes
 * Never selects duplicate strikes or invalid/disabled contracts.
 */
export function selectMultiStrikeContracts(params: {
  contracts: VerifiedOptionContract[];
  direction: OptionType;
  underlyingSpot: Decimal.Value;
  expiryDate: string;
  strikeCount: AllowedStrikeCount;
}): StrikeSelectionResult {
  const { contracts, direction, expiryDate, strikeCount } = params;
  const spot = new Decimal(params.underlyingSpot);

  if (spot.lte(0)) {
    return { valid: false, reason: 'Underlying SENSEX spot price must be positive.', atmStrike: null, legs: [] };
  }

  const pattern = STRIKE_PATTERNS[strikeCount];

  // Filter strictly to valid, enabled, same-underlying, same-expiry, same-direction contracts
  const eligible = contracts
    .filter(
      (c) =>
        c.underlying === 'SENSEX' &&
        c.exchange === 'BFO' &&
        c.optionType === direction &&
        c.expiryDate === expiryDate &&
        c.isEnabled &&
        Boolean(c.token) &&
        Boolean(c.tradingSymbol) &&
        c.lotSize > 0
    )
    .sort((a, b) => a.strike - b.strike);

  // Deduplicate by strike
  const byStrike = new Map<number, VerifiedOptionContract>();
  for (const c of eligible) {
    if (!byStrike.has(c.strike)) {
      byStrike.set(c.strike, c);
    }
  }

  const sortedStrikes = Array.from(byStrike.keys()).sort((a, b) => a - b);
  if (sortedStrikes.length === 0) {
    return {
      valid: false,
      reason: `No valid ${direction} contracts found for SENSEX expiry ${expiryDate}.`,
      atmStrike: null,
      legs: [],
    };
  }

  // Find available strike closest to current underlying spot (ATM)
  let atmIdx = 0;
  let minDiff = spot.minus(sortedStrikes[0]).abs();
  for (let i = 1; i < sortedStrikes.length; i++) {
    const diff = spot.minus(sortedStrikes[i]).abs();
    if (diff.lt(minDiff)) {
      minDiff = diff;
      atmIdx = i;
    }
  }

  const atmStrike = sortedStrikes[atmIdx];
  const legs: SelectedStrikeLeg[] = [];
  const usedTokens = new Set<string>();

  const addLeg = (idx: number, role: StrikeRole, offsetIndex: number): string | null => {
    if (idx < 0 || idx >= sortedStrikes.length) {
      return `Missing required ${role} ${offsetIndex} strike for ${direction} around ATM ${atmStrike} (only ${sortedStrikes.length} strikes available).`;
    }
    const strike = sortedStrikes[idx];
    const contract = byStrike.get(strike);
    if (!contract) {
      return `Contract unavailable for strike ${strike} ${direction}.`;
    }
    if (usedTokens.has(contract.token)) {
      return `Duplicate instrument token detected for strike ${strike} (${contract.token}).`;
    }
    usedTokens.add(contract.token);
    legs.push({
      role,
      offsetIndex,
      roleLabel: role === 'ATM' ? 'ATM' : `${role} ${offsetIndex}`,
      contract,
    });
    return null;
  };

  // 1. ATM
  const atmErr = addLeg(atmIdx, 'ATM', 0);
  if (atmErr) return { valid: false, reason: atmErr, atmStrike, legs: [] };

  // 2. OTM strikes: CE goes higher (+step), PE goes lower (-step)
  const otmDir = direction === 'CE' ? 1 : -1;
  for (let i = 1; i <= pattern.otmCount; i++) {
    const err = addLeg(atmIdx + i * otmDir, 'OTM', i);
    if (err) return { valid: false, reason: err, atmStrike, legs: [] };
  }

  // 3. ITM strikes: CE goes lower (-step), PE goes higher (+step)
  const itmDir = direction === 'CE' ? -1 : 1;
  for (let i = 1; i <= pattern.itmCount; i++) {
    const err = addLeg(atmIdx + i * itmDir, 'ITM', i);
    if (err) return { valid: false, reason: err, atmStrike, legs: [] };
  }

  if (legs.length !== strikeCount) {
    return {
      valid: false,
      reason: `Expected ${strikeCount} unique legs but resolved ${legs.length}.`,
      atmStrike,
      legs: [],
    };
  }

  return { valid: true, atmStrike, legs };
}

/**
 * Splits a valid option order quantity into child slices respecting exchange freeze quantity.
 * Every slice is a positive multiple of lotSize and <= freezeQuantity, and the sum equals totalQuantity.
 */
export function splitByFreezeQuantity(
  totalQuantity: number,
  lotSize: number,
  freezeQuantity: number = DEFAULT_BFO_SENSEX_FREEZE_QTY
): number[] {
  if (totalQuantity <= 0 || lotSize <= 0 || totalQuantity % lotSize !== 0) {
    throw new Error(`Invalid totalQuantity=${totalQuantity} for lotSize=${lotSize}`);
  }
  const maxSlice = Math.floor(freezeQuantity / lotSize) * lotSize;
  if (maxSlice <= 0) {
    throw new Error(`Invalid freezeQuantity=${freezeQuantity} for lotSize=${lotSize}`);
  }
  const slices: number[] = [];
  let remaining = totalQuantity;
  while (remaining > 0) {
    const slice = Math.min(remaining, maxSlice);
    slices.push(slice);
    remaining -= slice;
  }
  return slices;
}

export interface MultiStrikeLegInput {
  leg: SelectedStrikeLeg;
  livePremium: Decimal.Value | null;
  quoteTimestamp?: Date | null;
  freezeQuantity?: number;
}

export interface MultiStrikeLegAllocation {
  role: StrikeRole;
  roleLabel: string;
  strike: number;
  tradingSymbol: string;
  token: string;
  exchange: string;
  optionType: OptionType;
  expiryDate: string;
  lotSize: number;
  livePremium: Decimal;
  intendedCapital: Decimal;
  intendedSharePct: Decimal;
  costPerLot: Decimal;
  rawLots: Decimal;
  executableLots: number;
  executableQuantity: number;
  childOrderQuantities: number[];
  actualExecutableCapital: Decimal;
  estimatedEntryCharges: Decimal;
  totalEstimatedLegDebit: Decimal;
  unusedCapital: Decimal;
}

export interface MultiStrikeAllocationResult {
  allowed: boolean;
  reason: string | null;
  accountBalanceUsed: Decimal;
  capitalPercentage: Decimal;
  availableTradeCapital: Decimal;
  strikeCount: AllowedStrikeCount;
  intendedCapitalPerOption: Decimal;
  totalExecutableCapital: Decimal;
  totalEstimatedCharges: Decimal;
  totalEstimatedDebit: Decimal;
  totalUnusedCapital: Decimal;
  legs: MultiStrikeLegAllocation[];
}

/**
 * Computes FULLY DYNAMIC, EXACTLY EQUAL capital allocation per option using Decimal arithmetic.
 * Zero hardcoded monetary amounts. Never redistributes unused capital across legs.
 * Never rounds lots upward. Never exceeds total available trade capital.
 */
export function calculateMultiStrikeAllocation(params: {
  accountBalance: Decimal.Value;
  capitalPercentage: Decimal.Value;
  strikeCount: AllowedStrikeCount;
  legs: MultiStrikeLegInput[];
  now?: Date;
  maxQuoteAgeMs?: number;
  brokeragePerOrder?: Decimal.Value;
}): MultiStrikeAllocationResult {
  const zero = new Decimal(0);
  const balance = new Decimal(params.accountBalance);
  const pct = new Decimal(params.capitalPercentage);
  const count = params.strikeCount;

  const fail = (reason: string, avail = zero, perOpt = zero): MultiStrikeAllocationResult => ({
    allowed: false,
    reason,
    accountBalanceUsed: balance,
    capitalPercentage: pct,
    availableTradeCapital: avail,
    strikeCount: count,
    intendedCapitalPerOption: perOpt,
    totalExecutableCapital: zero,
    totalEstimatedCharges: zero,
    totalEstimatedDebit: zero,
    totalUnusedCapital: avail,
    legs: [],
  });

  if (balance.lte(0)) {
    return fail('Live Zebu available account balance must be positive.');
  }
  if (pct.lte(0) || pct.gt(100)) {
    return fail('Capital percentage must be greater than 0 and at most 100.');
  }
  if (!isAllowedStrikeCount(count)) {
    return fail(`Unsupported strike count: ${count}. Allowed values: 1, 2, 3, 5, 7, 9, 11.`);
  }
  if (params.legs.length !== count) {
    return fail(`Expected ${count} option legs, received ${params.legs.length}.`);
  }

  // Exact Available Trade Capital = Account Balance * (Percentage / 100)
  const availableTradeCapital = balance.mul(pct).div(100).toDecimalPlaces(4, Decimal.ROUND_DOWN);

  // Exact Equal Intended Capital Per Option (derived directly from original total, deterministic floor
  // so no leg arbitrarily receives more than another and sum <= availableTradeCapital)
  const intendedCapitalPerOption = availableTradeCapital.div(count).toDecimalPlaces(4, Decimal.ROUND_DOWN);
  const intendedSharePct = new Decimal(100).div(count).toDecimalPlaces(4);

  const now = params.now ?? new Date();
  const maxAgeMs = params.maxQuoteAgeMs ?? 15_000;

  const computedLegs: MultiStrikeLegAllocation[] = [];
  let totalExecutableCapital = zero;
  let totalEstimatedCharges = zero;
  let totalEstimatedDebit = zero;

  for (const item of params.legs) {
    const c = item.leg.contract;
    if (item.livePremium === null || item.livePremium === undefined || new Decimal(item.livePremium).lte(0)) {
      return fail(
        `Missing or invalid live option premium for ${c.tradingSymbol} (${item.leg.roleLabel}).`,
        availableTradeCapital,
        intendedCapitalPerOption
      );
    }
    if (item.quoteTimestamp) {
      const ageMs = Math.abs(now.getTime() - item.quoteTimestamp.getTime());
      if (ageMs > maxAgeMs) {
        return fail(
          `Stale option premium for ${c.tradingSymbol} (age ${ageMs}ms > ${maxAgeMs}ms).`,
          availableTradeCapital,
          intendedCapitalPerOption
        );
      }
    }

    const premium = new Decimal(item.livePremium);
    const costPerLot = premium.mul(c.lotSize);
    const rawLots = intendedCapitalPerOption.div(costPerLot);
    let executableLots = rawLots.floor().toNumber();

    // Ensure executableCapital + entry charges <= intendedCapitalPerOption (never exceed per-option cap!)
    let charges = zero;
    while (executableLots > 0) {
      const qty = executableLots * c.lotSize;
      const execCap = premium.mul(qty);
      charges = estimateEntryBuyCharges({
        optionPremium: premium,
        quantity: qty,
        brokeragePerOrder: params.brokeragePerOrder,
      }).totalCharges;
      if (execCap.plus(charges).lte(intendedCapitalPerOption)) {
        break;
      }
      executableLots -= 1;
    }

    if (executableLots < 1) {
      return fail(
        `Insufficient per-option capital (₹${intendedCapitalPerOption.toFixed(2)}) to buy even 1 lot of ${c.tradingSymbol} (${item.leg.roleLabel}, 1 lot = ₹${costPerLot.toFixed(2)} + charges). Safe failure policy: multi-strike trade blocked without redistributing capital.`,
        availableTradeCapital,
        intendedCapitalPerOption
      );
    }

    const executableQuantity = executableLots * c.lotSize;
    const actualExecutableCapital = premium.mul(executableQuantity).toDecimalPlaces(4);
    const totalEstimatedLegDebit = actualExecutableCapital.plus(charges).toDecimalPlaces(4);
    const unusedCapital = intendedCapitalPerOption.minus(actualExecutableCapital).toDecimalPlaces(4);
    const childOrderQuantities = splitByFreezeQuantity(
      executableQuantity,
      c.lotSize,
      item.freezeQuantity ?? DEFAULT_BFO_SENSEX_FREEZE_QTY
    );

    totalExecutableCapital = totalExecutableCapital.plus(actualExecutableCapital);
    totalEstimatedCharges = totalEstimatedCharges.plus(charges);
    totalEstimatedDebit = totalEstimatedDebit.plus(totalEstimatedLegDebit);

    computedLegs.push({
      role: item.leg.role,
      roleLabel: item.leg.roleLabel,
      strike: c.strike,
      tradingSymbol: c.tradingSymbol,
      token: c.token,
      exchange: c.exchange,
      optionType: c.optionType,
      expiryDate: c.expiryDate,
      lotSize: c.lotSize,
      livePremium: premium,
      intendedCapital: intendedCapitalPerOption,
      intendedSharePct,
      costPerLot,
      rawLots: rawLots.toDecimalPlaces(4),
      executableLots,
      executableQuantity,
      childOrderQuantities,
      actualExecutableCapital,
      estimatedEntryCharges: charges,
      totalEstimatedLegDebit,
      unusedCapital,
    });
  }

  // Final strict safety invariant: combined debit MUST NEVER exceed availableTradeCapital or accountBalance
  if (totalEstimatedDebit.gt(availableTradeCapital) || totalEstimatedDebit.gt(balance)) {
    return fail(
      `Combined multi-strike debit ₹${totalEstimatedDebit.toFixed(2)} exceeds permitted trade capital ₹${availableTradeCapital.toFixed(2)}.`,
      availableTradeCapital,
      intendedCapitalPerOption
    );
  }

  const totalUnusedCapital = availableTradeCapital.minus(totalExecutableCapital).toDecimalPlaces(4);

  return {
    allowed: true,
    reason: null,
    accountBalanceUsed: balance,
    capitalPercentage: pct,
    availableTradeCapital,
    strikeCount: count,
    intendedCapitalPerOption,
    totalExecutableCapital: totalExecutableCapital.toDecimalPlaces(4),
    totalEstimatedCharges: totalEstimatedCharges.toDecimalPlaces(4),
    totalEstimatedDebit: totalEstimatedDebit.toDecimalPlaces(4),
    totalUnusedCapital,
    legs: computedLegs,
  };
}
