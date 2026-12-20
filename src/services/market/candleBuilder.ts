import { EventEmitter } from 'events';
import { Decimal } from '../../utils/decimal.js';
import { floorToMinute } from '../../utils/time.js';

export type CandleSeriesType = 'ACTUAL_SENSEX' | 'SYNTHETIC_SENSEX';

export interface CandleBar {
  seriesType: CandleSeriesType;
  exchange: string;
  token: string;
  tradingSymbol: string;
  minuteStart: Date;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volume: number;
  isComplete: boolean;
  source: 'LIVE_WS' | 'HISTORICAL_TPSERIES';
}

/**
 * Aggregates live ticks into 1-minute IST-aligned candlesticks.
 * Emits:
 * - 'candle_update' on every tick (unfinished candle for UI chart rendering)
 * - 'candle_closed' ONLY when the minute boundary strictly advances (for strategy signal evaluation)
 */
export class CandleBuilder extends EventEmitter {
  private currentCandles = new Map<CandleSeriesType, CandleBar>();
  private completedCandles = new Map<CandleSeriesType, CandleBar[]>();

  constructor() {
    super();
    this.completedCandles.set('ACTUAL_SENSEX', []);
    this.completedCandles.set('SYNTHETIC_SENSEX', []);
  }

  public getCandles(seriesType: CandleSeriesType): CandleBar[] {
    const completed = this.completedCandles.get(seriesType) ?? [];
    const current = this.currentCandles.get(seriesType);
    return current ? [...completed, current] : [...completed];
  }

  public getCompletedCandles(seriesType: CandleSeriesType): CandleBar[] {
    return [...(this.completedCandles.get(seriesType) ?? [])];
  }

  public loadHistoricalCandles(seriesType: CandleSeriesType, bars: CandleBar[], currentMinuteStart?: Date): void {
    const byEpoch = new Map<number, CandleBar>();
    const cutoffMs = currentMinuteStart ? floorToMinute(currentMinuteStart).getTime() : Number.POSITIVE_INFINITY;

    let activeBar: CandleBar | null = null;
    for (const bar of bars) {
      const minuteMs = floorToMinute(bar.minuteStart).getTime();
      if (minuteMs === cutoffMs) {
        activeBar = { ...bar, minuteStart: new Date(minuteMs), isComplete: false };
      } else if (minuteMs < cutoffMs) {
        byEpoch.set(minuteMs, { ...bar, minuteStart: new Date(minuteMs), isComplete: true });
      }
    }

    const sorted = Array.from(byEpoch.values()).sort((a, b) => a.minuteStart.getTime() - b.minuteStart.getTime());
    this.completedCandles.set(seriesType, sorted);

    // Preserve/seed the current forming minute candle if no live tick has updated it yet
    if (activeBar) {
      const existingCurrent = this.currentCandles.get(seriesType);
      if (!existingCurrent || existingCurrent.minuteStart.getTime() < activeBar.minuteStart.getTime()) {
        this.currentCandles.set(seriesType, activeBar);
      }
    }
  }

  public ingestPrice(params: {
    seriesType: CandleSeriesType;
    exchange: string;
    token: string;
    tradingSymbol: string;
    price: Decimal;
    timestamp: Date;
    volume?: number;
  }): CandleBar {
    const minuteStart = floorToMinute(params.timestamp);
    const existing = this.currentCandles.get(params.seriesType);

    if (existing && existing.minuteStart.getTime() === minuteStart.getTime()) {
      // Update unfinished candle in place
      if (params.price.gt(existing.high)) existing.high = params.price;
      if (params.price.lt(existing.low)) existing.low = params.price;
      existing.close = params.price;
      if (params.volume !== undefined) existing.volume = params.volume;
      this.emit('candle_update', { ...existing });
      return existing;
    }

    // Ignore out-of-order older minute ticks
    if (existing && minuteStart.getTime() < existing.minuteStart.getTime()) {
      return existing;
    }

    // Close previous candle if a new minute has begun
    if (existing && minuteStart.getTime() > existing.minuteStart.getTime()) {
      this.finalizeCandle(params.seriesType, existing);
    }

    // Open new candle
    const nextBar: CandleBar = {
      seriesType: params.seriesType,
      exchange: params.exchange,
      token: params.token,
      tradingSymbol: params.tradingSymbol,
      minuteStart,
      open: params.price,
      high: params.price,
      low: params.price,
      close: params.price,
      volume: params.volume ?? 0,
      isComplete: false,
      source: 'LIVE_WS',
    };

    this.currentCandles.set(params.seriesType, nextBar);
    this.emit('candle_update', { ...nextBar });
    return nextBar;
  }

  /**
   * Called periodically by the backend clock (e.g., every second) so that even if
   * no tick arrives immediately at :00 of the next minute, a candle whose minute has
   * elapsed is finalized cleanly.
   */
  public flushElapsedCandles(now: Date): void {
    const currentMinuteStart = floorToMinute(now).getTime();
    for (const [seriesType, bar] of this.currentCandles.entries()) {
      if (bar.minuteStart.getTime() < currentMinuteStart) {
        this.finalizeCandle(seriesType, bar);
        this.currentCandles.delete(seriesType);
      }
    }
  }

  private finalizeCandle(seriesType: CandleSeriesType, bar: CandleBar): void {
    const closed: CandleBar = { ...bar, isComplete: true };
    const list = this.completedCandles.get(seriesType) ?? [];
    const last = list[list.length - 1];
    if (!last || last.minuteStart.getTime() !== closed.minuteStart.getTime()) {
      list.push(closed);
      this.completedCandles.set(seriesType, list);
      this.emit('candle_closed', closed);
    }
  }

  public reset(): void {
    this.currentCandles.clear();
    this.completedCandles.set('ACTUAL_SENSEX', []);
    this.completedCandles.set('SYNTHETIC_SENSEX', []);
  }
}
