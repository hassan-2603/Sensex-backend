import { Decimal } from 'decimal.js';

// Configure high precision for financial math
Decimal.set({
  precision: 28,
  rounding: Decimal.ROUND_HALF_UP,
});

export { Decimal };

export function toDecimal(value: Decimal.Value): Decimal {
  return new Decimal(value);
}

/**
 * Rounds a price to the nearest valid exchange tick size.
 * For BUY marketable limits, round UP; for SELL marketable limits, round DOWN.
 */
export function roundToTickSize(
  price: Decimal.Value,
  tickSize: Decimal.Value,
  mode: 'NEAREST' | 'UP' | 'DOWN' = 'NEAREST'
): Decimal {
  const p = new Decimal(price);
  const tick = new Decimal(tickSize);
  if (tick.lte(0)) {
    throw new Error(`Invalid tickSize: ${tick.toString()}`);
  }
  const ratio = p.div(tick);
  let rounded: Decimal;
  if (mode === 'UP') {
    rounded = ratio.ceil();
  } else if (mode === 'DOWN') {
    rounded = ratio.floor();
  } else {
    rounded = ratio.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  }
  return rounded.mul(tick);
}

/**
 * Computes nearest 100-point SENSEX ATM strike using exact decimal arithmetic.
 */
export function calculateSensexAtmStrike(referenceLevel: Decimal.Value): number {
  const level = new Decimal(referenceLevel);
  return level.div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).mul(100).toNumber();
}

/**
 * Computes weighted average fill price from an array of fills.
 */
export function calculateWeightedAveragePrice(
  fills: Array<{ quantity: number; price: Decimal.Value }>
): { totalQty: number; weightedAvgPrice: Decimal } {
  let totalQty = 0;
  let totalValue = new Decimal(0);

  for (const fill of fills) {
    if (fill.quantity <= 0) continue;
    totalQty += fill.quantity;
    totalValue = totalValue.plus(new Decimal(fill.price).mul(fill.quantity));
  }

  if (totalQty === 0) {
    return { totalQty: 0, weightedAvgPrice: new Decimal(0) };
  }

  return {
    totalQty,
    weightedAvgPrice: totalValue.div(totalQty),
  };
}

/**
 * Estimates BSE F&O (BFO) options brokerage, STT, exchange txn charges, SEBI, stamp duty, and GST.
 * Configurable defaults for Indian retail options orders (₹20/order brokerage).
 */
export function estimateOptionsCharges(params: {
  buyPrice: Decimal.Value;
  sellPrice: Decimal.Value;
  quantity: number;
  brokeragePerOrder?: Decimal.Value;
}): Decimal {
  const buyTurnover = new Decimal(params.buyPrice).mul(params.quantity);
  const sellTurnover = new Decimal(params.sellPrice).mul(params.quantity);
  const totalTurnover = buyTurnover.plus(sellTurnover);

  const brokerage = new Decimal(params.brokeragePerOrder ?? 20).mul(2); // buy + sell order
  const stt = sellTurnover.mul('0.001'); // 0.1% on sell premium value (options)
  const exchangeTxn = totalTurnover.mul('0.000325'); // ~0.0325% BSE options txn
  const sebi = totalTurnover.mul('0.000001'); // ₹10 per crore
  const stampDuty = buyTurnover.mul('0.00003'); // 0.003% on buy side
  const gst = brokerage.plus(exchangeTxn).plus(sebi).mul('0.18'); // 18% GST

  return brokerage.plus(stt).plus(exchangeTxn).plus(sebi).plus(stampDuty).plus(gst).toDecimalPlaces(2);
}
