import { env } from '../../config/env.js';
import { sha256Hex } from '../../utils/crypto.js';
import { logger } from '../../utils/logger.js';
import {
  IBrokerClient,
  ZebuApiError,
  ZebuCancelOrderResponse,
  ZebuLimitsResponse,
  ZebuOptionChainResponse,
  ZebuOrderBookItem,
  ZebuPlaceOrderParams,
  ZebuPlaceOrderResponse,
  ZebuPositionBookItem,
  ZebuQuickAuthParams,
  ZebuQuickAuthResponse,
  ZebuQuoteResponse,
  ZebuSearchScripResponse,
  ZebuSecurityInfoResponse,
  ZebuTPSeriesBar,
  ZebuTradeBookItem,
  ZebuUserDetailsResponse,
} from './types.js';

/**
 * Production Zebu MYNT NorenWClientTP REST adapter.
 * Implements official Noren jData/jKey form-urlencoded POST requests with
 * SHA-256 credential hashing, timeout protection, rate-limit handling, and session-expiry detection.
 */
export class ZebuRestClient implements IBrokerClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(baseUrl: string = env.ZEBU_REST_BASE_URL, timeoutMs: number = env.ZEBU_REQUEST_TIMEOUT_MS) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
  }

  private async postNoren<T>(endpoint: string, jData: Record<string, unknown>, jKey?: string): Promise<T> {
    const url = `${this.baseUrl}/${endpoint}`;
    const bodyParts = [`jData=${encodeURIComponent(JSON.stringify(jData))}`];
    if (jKey) {
      bodyParts.push(`jKey=${encodeURIComponent(jKey)}`);
    }
    const body = bodyParts.join('&');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: controller.signal,
      });

      if (res.status === 429) {
        throw new ZebuApiError(`Zebu API rate limit exceeded on ${endpoint}`, 'RATE_LIMITED');
      }

      if (res.status === 401 || res.status === 403) {
        throw new ZebuApiError(`Zebu API authentication rejected (${res.status}) on ${endpoint}`, 'AUTH_EXPIRED');
      }

      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ZebuApiError(
          `Non-JSON response from Zebu ${endpoint} (HTTP ${res.status})`,
          'INVALID_RESPONSE',
          text.slice(0, 300)
        );
      }

      if (!Array.isArray(parsed) && typeof parsed === 'object' && parsed !== null) {
        const obj = parsed as { stat?: string; emsg?: string };
        const emsg = (obj.emsg ?? '').toLowerCase();
        if (
          obj.stat === 'Not_Ok' &&
          (emsg.includes('session expired') || emsg.includes('invalid session') || emsg.includes('session key'))
        ) {
          throw new ZebuApiError(obj.emsg ?? 'Zebu session expired', 'AUTH_EXPIRED', parsed);
        }
      }

      return parsed as T;
    } catch (err) {
      if (err instanceof ZebuApiError) {
        throw err;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        logger.warn({ endpoint, timeoutMs: this.timeoutMs }, 'Zebu API request timed out');
        throw new ZebuApiError(`Zebu API request timed out after ${this.timeoutMs}ms on ${endpoint}`, 'TIMEOUT');
      }
      logger.error({ endpoint, err }, 'Zebu API network failure');
      throw new ZebuApiError(
        `Zebu API network error on ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
        'NETWORK'
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async quickAuth(params: ZebuQuickAuthParams): Promise<ZebuQuickAuthResponse> {
    const uid = params.uid.trim();
    const jData = {
      apkversion: params.apkversion ?? env.ZEBU_APK_VERSION,
      uid,
      pwd: sha256Hex(params.pwd),
      factor2: params.factor2.trim(),
      vc: params.vc.trim(),
      appkey: sha256Hex(`${uid}|${params.apiKey.trim()}`),
      imei: params.imei ?? env.ZEBU_IMEI,
      source: params.source ?? env.ZEBU_SOURCE,
    };
    return this.postNoren<ZebuQuickAuthResponse>('QuickAuth', jData);
  }

  async getUserDetails(uid: string, jKey: string): Promise<ZebuUserDetailsResponse> {
    return this.postNoren<ZebuUserDetailsResponse>('UserDetails', { uid }, jKey);
  }

  async getLimits(uid: string, actid: string, jKey: string): Promise<ZebuLimitsResponse> {
    return this.postNoren<ZebuLimitsResponse>('Limits', { uid, actid }, jKey);
  }

  async searchScrip(uid: string, exch: string, stext: string, jKey: string): Promise<ZebuSearchScripResponse> {
    return this.postNoren<ZebuSearchScripResponse>('SearchScrip', { uid, exch, stext }, jKey);
  }

  async getSecurityInfo(uid: string, exch: string, token: string, jKey: string): Promise<ZebuSecurityInfoResponse> {
    return this.postNoren<ZebuSecurityInfoResponse>('GetSecurityInfo', { uid, exch, token }, jKey);
  }

  async getOptionChain(
    uid: string,
    exch: string,
    tsym: string,
    strprc: string,
    cnt: number,
    jKey: string
  ): Promise<ZebuOptionChainResponse> {
    return this.postNoren<ZebuOptionChainResponse>(
      'GetOptionChain',
      { uid, exch, tsym, strprc, cnt: String(cnt) },
      jKey
    );
  }

  async getQuotes(uid: string, exch: string, token: string, jKey: string): Promise<ZebuQuoteResponse> {
    return this.postNoren<ZebuQuoteResponse>('GetQuotes', { uid, exch, token }, jKey);
  }

  async getTPSeries(
    uid: string,
    exch: string,
    token: string,
    stEpochSec: number,
    etEpochSec: number,
    intrv: string,
    jKey: string
  ): Promise<ZebuTPSeriesBar[]> {
    const res = await this.postNoren<ZebuTPSeriesBar[] | { stat: string; emsg?: string }>(
      'TPSeries',
      {
        uid,
        exch,
        token,
        st: String(Math.floor(stEpochSec)),
        et: String(Math.floor(etEpochSec)),
        intrv,
      },
      jKey
    );
    if (Array.isArray(res)) return res;
    if (res && res.stat === 'Not_Ok') {
      logger.warn({ exch, token, emsg: res.emsg }, 'TPSeries returned Not_Ok');
      return [];
    }
    return [];
  }

  async placeOrder(params: ZebuPlaceOrderParams, jKey: string): Promise<ZebuPlaceOrderResponse> {
    return this.postNoren<ZebuPlaceOrderResponse>(
      'PlaceOrder',
      {
        uid: params.uid,
        actid: params.actid,
        exch: params.exch,
        tsym: params.tsym,
        qty: params.qty,
        prc: params.prc,
        prd: params.prd,
        trantype: params.trantype,
        prctyp: params.prctyp,
        ret: params.ret,
        dscqty: params.dscqty ?? '0',
        ...(params.trgprc ? { trgprc: params.trgprc } : {}),
        ...(params.remarks ? { remarks: params.remarks } : {}),
        ordersource: params.ordersource ?? env.ZEBU_SOURCE,
      },
      jKey
    );
  }

  async cancelOrder(uid: string, norenordno: string, jKey: string): Promise<ZebuCancelOrderResponse> {
    return this.postNoren<ZebuCancelOrderResponse>('CancelOrder', { uid, norenordno }, jKey);
  }

  async getOrderBook(uid: string, jKey: string): Promise<ZebuOrderBookItem[]> {
    const res = await this.postNoren<ZebuOrderBookItem[] | { stat: string; emsg?: string }>('OrderBook', { uid }, jKey);
    if (Array.isArray(res)) return res;
    // Noren returns { stat: "Not_Ok", emsg: "no data" } when order book is empty
    if (res?.emsg?.toLowerCase().includes('no data')) return [];
    throw new ZebuApiError(res?.emsg ?? 'Failed to fetch OrderBook', 'BROKER_REJECTED', res);
  }

  async getSingleOrderHistory(uid: string, norenordno: string, jKey: string): Promise<ZebuOrderBookItem[]> {
    const res = await this.postNoren<ZebuOrderBookItem[] | { stat: string; emsg?: string }>(
      'SingleOrdHist',
      { uid, norenordno },
      jKey
    );
    if (Array.isArray(res)) return res;
    if (res?.emsg?.toLowerCase().includes('no data')) return [];
    throw new ZebuApiError(res?.emsg ?? 'Failed to fetch SingleOrdHist', 'BROKER_REJECTED', res);
  }

  async getTradeBook(uid: string, actid: string, jKey: string): Promise<ZebuTradeBookItem[]> {
    const res = await this.postNoren<ZebuTradeBookItem[] | { stat: string; emsg?: string }>(
      'TradeBook',
      { uid, actid },
      jKey
    );
    if (Array.isArray(res)) return res;
    if (res?.emsg?.toLowerCase().includes('no data')) return [];
    throw new ZebuApiError(res?.emsg ?? 'Failed to fetch TradeBook', 'BROKER_REJECTED', res);
  }

  async getPositionBook(uid: string, actid: string, jKey: string): Promise<ZebuPositionBookItem[]> {
    const res = await this.postNoren<ZebuPositionBookItem[] | { stat: string; emsg?: string }>(
      'PositionBook',
      { uid, actid },
      jKey
    );
    if (Array.isArray(res)) return res;
    if (res?.emsg?.toLowerCase().includes('no data')) return [];
    throw new ZebuApiError(res?.emsg ?? 'Failed to fetch PositionBook', 'BROKER_REJECTED', res);
  }
}
