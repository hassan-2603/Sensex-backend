import { ExitReason, OptionType } from '@prisma/client';
import { Decimal, estimateOptionsCharges } from '../../utils/decimal.js';
import { isAtOrAfterFinalExitTime } from '../../utils/time.js';
import { computeTriggerLevels, evaluateCompletedCandleSignal } from './signalEvaluator.js';
import { computeInitialStopLossState, evaluateOptionPremiumTick } from './stopLossEngine.js';

export interface HistoricalSyntheticBar {
  minuteStart: Date;
  open: Decimal.Value;
  high: Decimal.Value;
  low: Decimal.Value;
  close: Decimal.Value;
}

export interface HistoricalOptionBar {
  minuteStart: Date;
  open: Decimal.Value;
  high: Decimal.Value;
  low: Decimal.Value;
  close: Decimal.Value;
}

export interface BacktestDayInput {
  tradingDate: string;
  dayOpenSynthetic: Decimal.Value;
  syntheticCandles: HistoricalSyntheticBar[];
  ceOptionCandles: HistoricalOptionBar[];
  peOptionCandles: HistoricalOptionBar[];
  lotSize: number;
  lots: number;
  slippagePoints?: Decimal.Value;
  brokeragePerOrder?: Decimal.Value;
}

export interface BacktestTradeRecord {
  tradingDate: string;
  signalType: OptionType;
  atmStrike: number;
  signalMinute: string;
  entryMinute: string;
  exitMinute: string;
  quantity: number;
  entryPrice: string;
  exitPrice: string;
  initialStopLoss: string;
  breakevenActivated: boolean;
  exitReason: ExitReason;
  grossPnl: string;
  charges: string;
  netPnl: string;
}

export interface BacktestReport {
  isHypothetical: true;
  disclaimer: string;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: string;
  grossProfit: string;
  netProfit: string;
  totalCharges: string;
  averageProfit: string;
  averageLoss: string;
  maxDrawdown: string;
  slippagePointsAssumed: string;
  trades: BacktestTradeRecord[];
}

/**
 * Historical Backtester using actual historical CE/PE option candles.
 * Never uses index-point proxies or fixed premiums.
 */
export function runHistoricalBacktest(days: BacktestDayInput[]): BacktestReport {
  const trades: BacktestTradeRecord[] = [];
  let equity = new Decimal(0);
  let peakEquity = new Decimal(0);
  let maxDrawdown = new Decimal(0);
  let grossTotal = new Decimal(0);
  let netTotal = new Decimal(0);
  let chargesTotal = new Decimal(0);
  let totalWinNet = new Decimal(0);
  let totalLossNet = new Decimal(0);
  let winningTrades = 0;
  let losingTrades = 0;
  let slippageUsed = new Decimal(0);

  for (const day of days) {
    const triggers = computeTriggerLevels(day.dayOpenSynthetic);
    const slippage = new Decimal(day.slippagePoints ?? '0.5');
    slippageUsed = slippage;
    let dailyLocked = false;

    for (let i = 0; i < day.syntheticCandles.length; i++) {
      const c = day.syntheticCandles[i];
      const evalRes = evaluateCompletedCandleSignal({
        candle: {
          minuteStart: c.minuteStart,
          open: new Decimal(c.open),
          high: new Decimal(c.high),
          low: new Decimal(c.low),
          close: new Decimal(c.close),
          isComplete: true,
        },
        triggers,
        dailyLocked,
      });

      if (!evalRes.triggered || !evalRes.signalType || !evalRes.atmStrike) continue;
      dailyLocked = true;

      // Entry occurs on the NEXT 1-minute option candle's open
      const optionSeries = evalRes.signalType === 'CE' ? day.ceOptionCandles : day.peOptionCandles;
      const entryBarIdx = optionSeries.findIndex((ob) => ob.minuteStart.getTime() > c.minuteStart.getTime());
      if (entryBarIdx === -1) break;

      const entryBar = optionSeries[entryBarIdx];
      const rawEntry = new Decimal(entryBar.open);
      const entryPrice = rawEntry.plus(slippage);
      const quantity = day.lots * day.lotSize;
      let slState = computeInitialStopLossState(entryPrice);

      let exitPrice: Decimal | null = null;
      let exitReason: ExitReason = 'TIME_EXIT_15_15';
      let exitMinute = entryBar.minuteStart;

      for (let j = entryBarIdx; j < optionSeries.length; j++) {
        const ob = optionSeries[j];
        const high = new Decimal(ob.high);
        const low = new Decimal(ob.low);
        const close = new Decimal(ob.close);

        // Conservative intrabar evaluation: check SL breach on low first, then BE on high, then re-check close
        const lowEval = evaluateOptionPremiumTick(slState, low);
        if (lowEval.exitTriggered && lowEval.exitReason) {
          exitPrice = Decimal.max('0.05', slState.activeStopLoss.minus(slippage));
          exitReason = lowEval.exitReason;
          exitMinute = ob.minuteStart;
          break;
        }

        const highEval = evaluateOptionPremiumTick(slState, high);
        slState = highEval.nextState;

        const closeEval = evaluateOptionPremiumTick(slState, close);
        slState = closeEval.nextState;
        if (closeEval.exitTriggered && closeEval.exitReason) {
          exitPrice = Decimal.max('0.05', slState.activeStopLoss.minus(slippage));
          exitReason = closeEval.exitReason;
          exitMinute = ob.minuteStart;
          break;
        }

        if (isAtOrAfterFinalExitTime(ob.minuteStart)) {
          exitPrice = Decimal.max('0.05', close.minus(slippage));
          exitReason = 'TIME_EXIT_15_15';
          exitMinute = ob.minuteStart;
          break;
        }
      }

      if (!exitPrice) {
        const lastBar = optionSeries[optionSeries.length - 1];
        exitPrice = Decimal.max('0.05', new Decimal(lastBar.close).minus(slippage));
        exitMinute = lastBar.minuteStart;
      }

      const gross = exitPrice.minus(entryPrice).mul(quantity);
      const charges = estimateOptionsCharges({
        buyPrice: entryPrice,
        sellPrice: exitPrice,
        quantity,
        brokeragePerOrder: day.brokeragePerOrder,
      });
      const net = gross.minus(charges);

      grossTotal = grossTotal.plus(gross);
      chargesTotal = chargesTotal.plus(charges);
      netTotal = netTotal.plus(net);

      if (net.gt(0)) {
        winningTrades += 1;
        totalWinNet = totalWinNet.plus(net);
      } else {
        losingTrades += 1;
        totalLossNet = totalLossNet.plus(net);
      }

      equity = equity.plus(net);
      if (equity.gt(peakEquity)) peakEquity = equity;
      const dd = peakEquity.minus(equity);
      if (dd.gt(maxDrawdown)) maxDrawdown = dd;

      trades.push({
        tradingDate: day.tradingDate,
        signalType: evalRes.signalType,
        atmStrike: evalRes.atmStrike,
        signalMinute: c.minuteStart.toISOString(),
        entryMinute: entryBar.minuteStart.toISOString(),
        exitMinute: exitMinute.toISOString(),
        quantity,
        entryPrice: entryPrice.toFixed(2),
        exitPrice: exitPrice.toFixed(2),
        initialStopLoss: slState.initialStopLoss.toFixed(2),
        breakevenActivated: slState.breakevenActivated,
        exitReason,
        grossPnl: gross.toFixed(2),
        charges: charges.toFixed(2),
        netPnl: net.toFixed(2),
      });

      break; // max 1 trade per day
    }
  }

  const totalTrades = trades.length;
  const winRatePct = totalTrades > 0 ? new Decimal(winningTrades).div(totalTrades).mul(100).toFixed(2) : '0.00';
  const avgProfit = winningTrades > 0 ? totalWinNet.div(winningTrades).toFixed(2) : '0.00';
  const avgLoss = losingTrades > 0 ? totalLossNet.div(losingTrades).toFixed(2) : '0.00';

  return {
    isHypothetical: true,
    disclaimer: 'Hypothetical historical backtest results using historical option candles. Does not represent actual live trading performance.',
    totalTrades,
    winningTrades,
    losingTrades,
    winRatePct,
    grossProfit: grossTotal.toFixed(2),
    netProfit: netTotal.toFixed(2),
    totalCharges: chargesTotal.toFixed(2),
    averageProfit: avgProfit,
    averageLoss: avgLoss,
    maxDrawdown: maxDrawdown.toFixed(2),
    slippagePointsAssumed: slippageUsed.toFixed(2),
    trades,
  };
}
