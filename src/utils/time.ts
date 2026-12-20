/**
 * Authoritative IST (Asia/Kolkata, UTC+05:30) time utilities.
 * Never depends on browser clock; supports injectable clock for deterministic tests.
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export interface ClockProvider {
  now(): Date;
}

export const systemClock: ClockProvider = {
  now: () => new Date(),
};

export interface IstParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
  dateString: string; // YYYY-MM-DD
  timeString: string; // HH:mm:ss
  hhmm: string; // HH:mm
  minutesSinceMidnight: number;
}

export function getIstParts(date: Date = systemClock.now()): IstParts {
  const istDate = new Date(date.getTime() + IST_OFFSET_MS);
  const year = istDate.getUTCFullYear();
  const month = istDate.getUTCMonth() + 1;
  const day = istDate.getUTCDate();
  const hour = istDate.getUTCHours();
  const minute = istDate.getUTCMinutes();
  const second = istDate.getUTCSeconds();

  const pad = (n: number) => String(n).padStart(2, '0');
  const dateString = `${year}-${pad(month)}-${pad(day)}`;
  const hhmm = `${pad(hour)}:${pad(minute)}`;
  const timeString = `${hhmm}:${pad(second)}`;

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dateString,
    timeString,
    hhmm,
    minutesSinceMidnight: hour * 60 + minute,
  };
}

export function getIstDateString(date: Date = systemClock.now()): string {
  return getIstParts(date).dateString;
}

export function formatIstIso(date: Date = systemClock.now()): string {
  const p = getIstParts(date);
  return `${p.dateString}T${p.timeString}+05:30`;
}

/**
 * Constructs a UTC Date object representing a specific IST date and time.
 */
export function istToUtcDate(dateString: string, hhmm: string, seconds = 0): Date {
  const [y, m, d] = dateString.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  const utcMs = Date.UTC(y, m - 1, d, hh, mm, seconds, 0) - IST_OFFSET_MS;
  return new Date(utcMs);
}

/**
 * Floors a timestamp to the start of its 1-minute candle boundary.
 */
export function floorToMinute(date: Date): Date {
  return new Date(Math.floor(date.getTime() / 60_000) * 60_000);
}

/**
 * Computes the next 06:00:00 AM IST timestamp normalized to UTC Date.
 * Zebu / Noren sessions reset daily at BOD (~06:00 AM IST).
 */
export function getNext0600IstUtc(now: Date = systemClock.now()): Date {
  const ist = getIstParts(now);
  const today0600 = istToUtcDate(ist.dateString, '06:00', 0);
  if (now.getTime() < today0600.getTime()) {
    return today0600;
  }
  return new Date(today0600.getTime() + 24 * 60 * 60 * 1000);
}

// Strategy time windows in minutes since midnight IST
export const MARKET_OPEN_MIN = 9 * 60 + 15; // 09:15 IST
export const SIGNAL_WINDOW_START_MIN = 9 * 60 + 20; // 09:20 IST
export const SIGNAL_WINDOW_END_MIN = 12 * 60 + 0; // 12:00 IST
export const FINAL_EXIT_MIN = 15 * 60 + 15; // 15:15 IST
export const MARKET_CLOSE_MIN = 15 * 60 + 30; // 15:30 IST

export function isBeforeMarketOpen(date: Date): boolean {
  return getIstParts(date).minutesSinceMidnight < MARKET_OPEN_MIN;
}

export function isMarketOpen(date: Date): boolean {
  const m = getIstParts(date).minutesSinceMidnight;
  return m >= MARKET_OPEN_MIN && m <= MARKET_CLOSE_MIN;
}

/**
 * Returns true if a completed candle whose minuteStart is `candleMinuteStart`
 * falls within the strategy signal detection window 09:20 to 12:00 IST inclusive.
 */
export function isCandleInSignalWindow(candleMinuteStart: Date): boolean {
  const m = getIstParts(candleMinuteStart).minutesSinceMidnight;
  return m >= SIGNAL_WINDOW_START_MIN && m <= SIGNAL_WINDOW_END_MIN;
}

export function isAfterSignalWindow(date: Date): boolean {
  const p = getIstParts(date);
  // After 12:01:00 IST, the 12:00 candle has completed
  return p.minutesSinceMidnight > SIGNAL_WINDOW_END_MIN;
}

export function isAtOrAfterFinalExitTime(date: Date): boolean {
  return getIstParts(date).minutesSinceMidnight >= FINAL_EXIT_MIN;
}

/**
 * Returns true if the given date falls on Saturday (6) or Sunday (0) in IST.
 */
export function isWeekendIst(date: Date): boolean {
  const istDate = new Date(date.getTime() + IST_OFFSET_MS);
  const dow = istDate.getUTCDay();
  return dow === 0 || dow === 6;
}

/**
 * Returns true if the given IST date is a valid exchange trading day
 * (not a weekend and not listed in configured BSE exchange holidays).
 */
export function isExchangeTradingDay(date: Date, holidayDates: string[] = []): boolean {
  if (isWeekendIst(date)) return false;
  const dateStr = getIstDateString(date);
  return !holidayDates.includes(dateStr);
}
