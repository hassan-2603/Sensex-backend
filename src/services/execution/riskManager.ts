import { TradingMode } from '@prisma/client';
import { Decimal } from '../../utils/decimal.js';
import { STRATEGY_DOCUMENTED_LOT_SIZE, VerifiedOptionContract } from '../market/instrumentMaster.js';

export interface RiskConfigSnapshot {
  tradingMode: TradingMode;
  parityPolicyConfirmed: boolean;
  lotSizeConfirmed: boolean;
  confirmedLotSize: number | null;
  numberOfLots: number;
  maxQuantityLimit: number;
  maxDailyLossLimit: Decimal;
  maxOrderValueLimit: Decimal;
  newEntriesEnabled: boolean;
  emergencyStopActive: boolean;
}

export interface EntryRiskContext {
  config: RiskConfigSnapshot;
  contract: VerifiedOptionContract;
  estimatedOptionPrice: Decimal;
  brokerAuthenticated: boolean;
  bfoEnabled: boolean;
  marketDataHealthy: boolean;
  dailyLocked: boolean;
  reconciliationRequired: boolean;
  hasOpenPositionOrPendingOrder: boolean;
  availableMargin: Decimal | null;
  realizedDailyPnl: Decimal;
}

export interface RiskCheckResult {
  allowed: boolean;
  orderQuantity: number;
  estimatedOrderValue: Decimal;
  reasons: string[];
}

/**
 * Computes exact order quantity and validates every pre-trade risk & safety control.
 */
export function evaluateEntryRisk(ctx: EntryRiskContext): RiskCheckResult {
  const reasons: string[] = [];
  const { config, contract } = ctx;

  if (config.emergencyStopActive) {
    reasons.push('Global Emergency STOP is active.');
  }
  if (!config.newEntriesEnabled) {
    reasons.push('New entries are disabled.');
  }
  if (ctx.reconciliationRequired) {
    reasons.push('Unresolved broker reconciliation mismatch; new entries are frozen.');
  }
  if (ctx.dailyLocked) {
    reasons.push('One-trade-per-day limit already reached.');
  }
  if (ctx.hasOpenPositionOrPendingOrder) {
    reasons.push('An open position or pending entry order already exists.');
  }
  if (!ctx.marketDataHealthy) {
    reasons.push('Market data connection is disconnected or stale.');
  }

  // Lot size validation & discrepancy check
  if (!Number.isInteger(contract.lotSize) || contract.lotSize <= 0) {
    reasons.push(`Invalid contract lot size: ${contract.lotSize}`);
  }
  if (
    contract.lotSize !== STRATEGY_DOCUMENTED_LOT_SIZE &&
    (!config.lotSizeConfirmed || config.confirmedLotSize !== contract.lotSize)
  ) {
    reasons.push(
      `Lot size discrepancy: broker master reports ${contract.lotSize} (strategy states ${STRATEGY_DOCUMENTED_LOT_SIZE}). User confirmation required.`
    );
  }

  if (!Number.isInteger(config.numberOfLots) || config.numberOfLots <= 0) {
    reasons.push(`Invalid number of lots: ${config.numberOfLots}`);
  }

  // ORDER QUANTITY = NUMBER OF LOTS * VERIFIED LOT SIZE (computed exactly once)
  const orderQuantity = config.numberOfLots * contract.lotSize;
  if (orderQuantity <= 0 || orderQuantity % contract.lotSize !== 0) {
    reasons.push(`Calculated order quantity ${orderQuantity} is not a valid positive multiple of lot size ${contract.lotSize}.`);
  }
  if (orderQuantity > config.maxQuantityLimit) {
    reasons.push(`Order quantity ${orderQuantity} exceeds maxQuantityLimit (${config.maxQuantityLimit}).`);
  }

  if (ctx.estimatedOptionPrice.lte(0)) {
    reasons.push(`Invalid estimated option premium: ${ctx.estimatedOptionPrice.toString()}`);
  }

  const estimatedOrderValue = ctx.estimatedOptionPrice.mul(orderQuantity);
  if (estimatedOrderValue.gt(config.maxOrderValueLimit)) {
    reasons.push(
      `Estimated order value ₹${estimatedOrderValue.toFixed(2)} exceeds maxOrderValueLimit ₹${config.maxOrderValueLimit.toFixed(2)}.`
    );
  }

  // Daily loss limit check (realizedDailyPnl is negative when losing)
  if (ctx.realizedDailyPnl.lte(config.maxDailyLossLimit.negated())) {
    reasons.push(
      `Daily realized loss ₹${ctx.realizedDailyPnl.abs().toFixed(2)} has reached maxDailyLossLimit ₹${config.maxDailyLossLimit.toFixed(2)}.`
    );
  }

  // Live trading specific checks
  if (config.tradingMode === 'LIVE_AUTO' || config.tradingMode === 'LIVE_MANUAL') {
    if (!ctx.brokerAuthenticated) {
      reasons.push('Zebu broker session is not authenticated or has expired.');
    }
    if (!ctx.bfoEnabled) {
      reasons.push('BFO exchange segment is not enabled on the connected Zebu account.');
    }
    if (ctx.availableMargin !== null && estimatedOrderValue.gt(ctx.availableMargin)) {
      reasons.push(
        `Insufficient available margin: required ₹${estimatedOrderValue.toFixed(2)}, available ₹${ctx.availableMargin.toFixed(2)}.`
      );
    }
  }

  if (config.tradingMode === 'LIVE_AUTO' && !config.parityPolicyConfirmed) {
    reasons.push('Synthetic parity strike policy must be explicitly confirmed before LIVE AUTO trading.');
  }

  return {
    allowed: reasons.length === 0,
    orderQuantity,
    estimatedOrderValue,
    reasons,
  };
}
