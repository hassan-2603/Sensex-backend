import { OptionType } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { Decimal } from '../../utils/decimal.js';
import { getIstDateString } from '../../utils/time.js';
import { IBrokerClient, ZebuScripItem } from '../zebu/types.js';

export const STRATEGY_DOCUMENTED_LOT_SIZE = 20;

export interface VerifiedIndexInstrument {
  exchange: string;
  token: string;
  tradingSymbol: string;
  name: string;
}

export interface VerifiedOptionContract {
  id?: string;
  underlying: 'SENSEX';
  exchange: string;
  token: string;
  tradingSymbol: string;
  optionType: OptionType;
  strike: number;
  expiryDate: string; // YYYY-MM-DD
  isWeekly: boolean;
  lotSize: number;
  tickSize: Decimal;
  freezeQty?: number;
  isEnabled: boolean;
  verifiedAt: Date;
}

export interface ContractValidationResult {
  valid: boolean;
  errors: string[];
  lotSizeDiscrepancy: boolean;
  expectedLotSize: number;
  actualLotSize: number | null;
}

const MONTH_MAP: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

/**
 * Parses Noren expiry date strings such as "12-DEC-2026" or "2026-12-12" into YYYY-MM-DD.
 */
export function parseBrokerExpiryDate(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toUpperCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const match = trimmed.match(/^(\d{1,2})-([A-Z]{3})-(\d{4})$/);
  if (!match) return null;
  const day = Number(match[1]);
  const month = MONTH_MAP[match[2]];
  const year = Number(match[3]);
  if (!month || day < 1 || day > 31) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Validates all required fields of a SENSEX option contract before any order is allowed.
 * Blocks if any field is missing, contradictory, or invalid.
 */
export function validateOptionContract(
  contract: Partial<VerifiedOptionContract> | null | undefined,
  expected: {
    optionType: OptionType;
    strike: number;
    expiryDate: string;
    todayIst?: string;
  }
): ContractValidationResult {
  const errors: string[] = [];
  const today = expected.todayIst ?? getIstDateString();

  if (!contract) {
    return {
      valid: false,
      errors: ['Option contract is missing.'],
      lotSizeDiscrepancy: false,
      expectedLotSize: STRATEGY_DOCUMENTED_LOT_SIZE,
      actualLotSize: null,
    };
  }

  if (contract.underlying !== 'SENSEX') {
    errors.push(`Invalid underlying: expected SENSEX, got ${String(contract.underlying)}`);
  }
  if (!contract.exchange || contract.exchange !== 'BFO') {
    errors.push(`Invalid exchange segment: expected BFO, got ${String(contract.exchange)}`);
  }
  if (!contract.tradingSymbol || !contract.tradingSymbol.toUpperCase().includes('SENSEX')) {
    errors.push(`Invalid trading symbol: ${String(contract.tradingSymbol)}`);
  }
  if (!contract.token || !String(contract.token).trim()) {
    errors.push('Instrument token is missing.');
  }
  if (contract.optionType !== expected.optionType) {
    errors.push(`Option type mismatch: expected ${expected.optionType}, got ${String(contract.optionType)}`);
  }
  if (contract.strike !== expected.strike || contract.strike % 100 !== 0) {
    errors.push(`Strike mismatch: expected ${expected.strike}, got ${String(contract.strike)}`);
  }
  if (!contract.expiryDate || contract.expiryDate !== expected.expiryDate) {
    errors.push(`Expiry mismatch: expected ${expected.expiryDate}, got ${String(contract.expiryDate)}`);
  }
  if (contract.expiryDate && contract.expiryDate < today) {
    errors.push(`Contract expiry ${contract.expiryDate} is already expired (today: ${today}).`);
  }
  if (!contract.isEnabled) {
    errors.push('Contract is not enabled for trading.');
  }
  if (!contract.lotSize || !Number.isInteger(contract.lotSize) || contract.lotSize <= 0) {
    errors.push(`Invalid lot size: ${String(contract.lotSize)}`);
  }
  if (!contract.tickSize || new Decimal(contract.tickSize).lte(0)) {
    errors.push(`Invalid tick size: ${String(contract.tickSize)}`);
  }

  const actualLotSize = typeof contract.lotSize === 'number' && contract.lotSize > 0 ? contract.lotSize : null;
  const lotSizeDiscrepancy = actualLotSize !== null && actualLotSize !== STRATEGY_DOCUMENTED_LOT_SIZE;

  return {
    valid: errors.length === 0,
    errors,
    lotSizeDiscrepancy,
    expectedLotSize: STRATEGY_DOCUMENTED_LOT_SIZE,
    actualLotSize,
  };
}

/**
 * Selects the nearest eligible weekly SENSEX expiry date from verified broker contracts.
 * Excludes expired contracts (< todayIst) and never assumes calendar dates without broker data.
 */
export function selectNearestEligibleWeeklyExpiry(
  contracts: VerifiedOptionContract[],
  todayIst: string = getIstDateString()
): string | null {
  const eligibleExpiries = Array.from(
    new Set(
      contracts
        .filter((c) => c.underlying === 'SENSEX' && c.exchange === 'BFO' && c.isEnabled && c.expiryDate >= todayIst)
        .map((c) => c.expiryDate)
    )
  ).sort();

  return eligibleExpiries.length > 0 ? eligibleExpiries[0] : null;
}

export class InstrumentMasterService {
  private sensexIndex: VerifiedIndexInstrument | null = null;
  private cachedContracts: VerifiedOptionContract[] = [];
  private lastRefreshedAt: Date | null = null;

  constructor(private readonly client: IBrokerClient) {}

  getSensexIndex(): VerifiedIndexInstrument | null {
    return this.sensexIndex;
  }

  getCachedContracts(): VerifiedOptionContract[] {
    return this.cachedContracts;
  }

  getLastRefreshedAt(): Date | null {
    return this.lastRefreshedAt;
  }

  /**
   * Dynamically resolves the BSE SENSEX index token from Zebu SearchScrip,
   * falling back cleanly to verified index quote lookup for `BSE|1` when BSE cash order search is restricted.
   * Never uses futures or option prices for the index instrument.
   */
  async discoverSensexIndex(uid: string, jKey: string): Promise<VerifiedIndexInstrument> {
    try {
      const res = await this.client.searchScrip(uid, 'BSE', 'SENSEX', jKey);
      if (res.stat === 'Ok' && res.values?.length) {
        const indexMatch =
          res.values.find(
            (v) =>
              v.exch === 'BSE' &&
              (v.instname?.toUpperCase() === 'INDEX' || v.tsym.toUpperCase() === 'SENSEX' || v.cname?.toUpperCase() === 'SENSEX')
          ) ?? res.values.find((v) => v.exch === 'BSE' && v.tsym.toUpperCase().includes('SENSEX'));

        if (indexMatch?.token) {
          this.sensexIndex = {
            exchange: indexMatch.exch,
            token: indexMatch.token,
            tradingSymbol: indexMatch.tsym,
            name: indexMatch.cname ?? 'BSE SENSEX',
          };
          return this.sensexIndex;
        }
      }
    } catch {
      // SearchScrip for BSE can return "Exchange Not enabled" on F&O-only accounts even though BSE|1 market data works
    }

    // Direct verification of official Zebu BSE SENSEX index token ("BSE|1") via GetQuotes
    const quote = await this.client.getQuotes(uid, 'BSE', '1', jKey);
    if (quote.stat === 'Ok' && quote.token) {
      this.sensexIndex = {
        exchange: quote.exch ?? 'BSE',
        token: quote.token,
        tradingSymbol: quote.tsym ?? 'SENSEX',
        name: 'BSE SENSEX',
      };
      return this.sensexIndex;
    }

    throw new Error(`Unable to verify BSE|1 SENSEX index quote from Zebu: ${quote.emsg ?? 'no response'}`);
  }

  /**
   * Discovers BFO SENSEX weekly option contracts around the given spot price using
   * Zebu SearchScrip + GetOptionChain + GetSecurityInfo, verifying lot size and tick size.
   */
  async refreshSensexOptionChain(
    uid: string,
    jKey: string,
    spotPrice: number,
    todayIst: string = getIstDateString()
  ): Promise<{ contracts: VerifiedOptionContract[]; nearestExpiry: string | null; lotSize: number | null }> {
    const atmStrike = Math.round(spotPrice / 100) * 100;
    const isExactSensex = (tsym: string) => {
      const upper = tsym.toUpperCase();
      return upper.startsWith('SENSEX') && !upper.startsWith('SENSEX50');
    };

    // Search with ATM strike first so Zebu SearchScrip returns SENSEX 30 contracts instead of SENSEX50
    let optionItems: ZebuScripItem[] = [];
    const queries = [`SENSEX ${atmStrike}`, `SENSEX ${atmStrike + 100}`, `SENSEX ${atmStrike - 100}`, 'SENSEX'];
    for (const q of queries) {
      const search = await this.client.searchScrip(uid, 'BFO', q, jKey);
      if (search.stat === 'Ok' && search.values?.length) {
        const matched = search.values.filter(
          (v) => v.exch === 'BFO' && (v.optt === 'CE' || v.optt === 'PE') && isExactSensex(v.tsym)
        );
        if (matched.length > 0) {
          optionItems = matched;
          break;
        }
      }
    }

    if (optionItems.length === 0) {
      throw new Error(`No BFO SENSEX CE/PE option contracts returned by Zebu SearchScrip around strike ${atmStrike}.`);
    }

    // Pick a seed trading symbol for nearest valid expiry to query full option chain around spot
    const parsedSeed = optionItems
      .map((item) => ({ item, expiry: parseBrokerExpiryDate(item.exd) }))
      .filter((x): x is { item: ZebuScripItem; expiry: string } => Boolean(x.expiry && x.expiry >= todayIst))
      .sort((a, b) => a.expiry.localeCompare(b.expiry));

    let chainItems: ZebuScripItem[] = optionItems;
    if (parsedSeed.length > 0) {
      const nearestSeed = parsedSeed[0].item;
      const chainRes = await this.client.getOptionChain(
        uid,
        'BFO',
        nearestSeed.tsym,
        String(Math.round(spotPrice / 100) * 100),
        15,
        jKey
      );
      if (chainRes.stat === 'Ok' && chainRes.values?.length) {
        chainItems = chainRes.values;
      }
    }

    const verified: VerifiedOptionContract[] = [];
    for (const item of chainItems) {
      if (item.exch !== 'BFO' || (item.optt !== 'CE' && item.optt !== 'PE')) continue;
      const strike = Number(item.strprc);
      if (!Number.isFinite(strike) || strike <= 0) continue;

      let expiryDate = parseBrokerExpiryDate(item.exd);
      let lotSize = item.ls ? Number(item.ls) : 0;
      let tickSize = item.ti ? new Decimal(item.ti) : new Decimal(0);
      let freezeQty: number | undefined;

      // Verify missing metadata via GetSecurityInfo
      if (!expiryDate || !lotSize || tickSize.lte(0)) {
        const info = await this.client.getSecurityInfo(uid, item.exch, item.token, jKey);
        if (info.stat === 'Ok') {
          expiryDate = expiryDate ?? parseBrokerExpiryDate(info.exd);
          if (!lotSize && info.ls) lotSize = Number(info.ls);
          if (tickSize.lte(0) && info.ti) tickSize = new Decimal(info.ti);
          if (info.frzqty && Number(info.frzqty) > 0) freezeQty = Number(info.frzqty);
        }
      }

      if (!expiryDate || expiryDate < todayIst || !lotSize || tickSize.lte(0)) {
        continue;
      }

      const contract: VerifiedOptionContract = {
        underlying: 'SENSEX',
        exchange: item.exch,
        token: item.token,
        tradingSymbol: item.tsym,
        optionType: item.optt as OptionType,
        strike,
        expiryDate,
        isWeekly: true,
        lotSize,
        tickSize,
        freezeQty,
        isEnabled: true,
        verifiedAt: new Date(),
      };

      const saved = await prisma.optionContracts.upsert({
        where: { tradingSymbol: contract.tradingSymbol },
        create: {
          underlying: contract.underlying,
          exchange: contract.exchange,
          token: contract.token,
          tradingSymbol: contract.tradingSymbol,
          optionType: contract.optionType,
          strike: contract.strike,
          expiryDate: contract.expiryDate,
          isWeekly: contract.isWeekly,
          lotSize: contract.lotSize,
          tickSize: contract.tickSize.toFixed(4),
          isEnabled: contract.isEnabled,
          verifiedAt: contract.verifiedAt,
        },
        update: {
          token: contract.token,
          lotSize: contract.lotSize,
          tickSize: contract.tickSize.toFixed(4),
          isEnabled: contract.isEnabled,
          verifiedAt: contract.verifiedAt,
        },
      });

      contract.id = saved.id;
      verified.push(contract);
    }

    this.cachedContracts = verified;
    this.lastRefreshedAt = new Date();

    const nearestExpiry = selectNearestEligibleWeeklyExpiry(verified, todayIst);
    const sample = verified.find((c) => c.expiryDate === nearestExpiry);

    return {
      contracts: verified,
      nearestExpiry,
      lotSize: sample?.lotSize ?? null,
    };
  }

  /**
   * Finds a verified CE or PE contract for the specified strike and nearest eligible weekly expiry.
   */
  findContract(
    optionType: OptionType,
    strike: number,
    todayIst: string = getIstDateString()
  ): { contract: VerifiedOptionContract | null; nearestExpiry: string | null } {
    const nearestExpiry = selectNearestEligibleWeeklyExpiry(this.cachedContracts, todayIst);
    if (!nearestExpiry) {
      return { contract: null, nearestExpiry: null };
    }
    const contract =
      this.cachedContracts.find(
        (c) =>
          c.underlying === 'SENSEX' &&
          c.exchange === 'BFO' &&
          c.optionType === optionType &&
          c.strike === strike &&
          c.expiryDate === nearestExpiry &&
          c.isEnabled
      ) ?? null;

    return { contract, nearestExpiry };
  }

  /**
   * Used in tests or offline initialization to load pre-verified contracts.
   */
  setContractsForTesting(contracts: VerifiedOptionContract[]): void {
    this.cachedContracts = contracts;
    this.lastRefreshedAt = new Date();
  }
}
