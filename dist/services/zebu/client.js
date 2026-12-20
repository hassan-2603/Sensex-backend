import { env } from '../../config/env.js';
import { resolveTotp, sha256Hex } from '../../utils/crypto.js';
import { logger } from '../../utils/logger.js';
import { BrokerOrderRateLimiter } from '../execution/orderRateLimiter.js';
import { ZebuApiError, } from './types.js';
/**
 * Production Zebu MYNT NorenWClientTP REST adapter.
 * Implements official Noren jData/jKey form-urlencoded POST requests with
 * SHA-256 credential hashing, timeout protection, rate-limit handling, and session-expiry detection.
 */
export class ZebuRestClient {
    legacyBaseUrl;
    oauthBaseUrl;
    timeoutMs;
    orderRateLimiter = new BrokerOrderRateLimiter(8, 115, 1000);
    authMode = 'LEGACY_NOREN';
    constructor(baseUrl = env.ZEBU_REST_BASE_URL, timeoutMs = env.ZEBU_REQUEST_TIMEOUT_MS, oauthBaseUrl = 'https://go.mynt.in/NorenWClientAPI') {
        this.legacyBaseUrl = baseUrl.replace(/\/+$/, '');
        this.oauthBaseUrl = oauthBaseUrl.replace(/\/+$/, '');
        this.timeoutMs = timeoutMs;
    }
    setAuthMode(mode) {
        this.authMode = mode;
    }
    getAuthMode() {
        return this.authMode;
    }
    async postNoren(endpoint, jData, jKey) {
        const isOAuth = this.authMode === 'OAUTH_BEARER' && endpoint !== 'QuickAuth';
        const rootUrl = isOAuth ? this.oauthBaseUrl : this.legacyBaseUrl;
        const url = `${rootUrl}/${endpoint}`;
        // Never mix legacy jKey with OAuth Bearer token flow
        const bodyParts = [`jData=${JSON.stringify(jData)}`];
        const headers = {
            'Content-Type': 'application/x-www-form-urlencoded',
        };
        if (jKey) {
            if (isOAuth) {
                headers['Authorization'] = `Bearer ${jKey}`;
            }
            else {
                bodyParts.push(`jKey=${jKey}`);
            }
        }
        const body = bodyParts.join('&');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers,
                body,
                signal: controller.signal,
            });
            if (res.status === 429) {
                throw new ZebuApiError(`Zebu API rate limit exceeded on ${endpoint}`, 'RATE_LIMITED');
            }
            const text = await res.text();
            let parsed;
            try {
                parsed = JSON.parse(text);
            }
            catch {
                if (res.status === 401 || res.status === 403) {
                    throw new ZebuApiError(`Zebu API authentication rejected (${res.status}) on ${endpoint}`, 'AUTH_EXPIRED', text.slice(0, 300));
                }
                throw new ZebuApiError(`Non-JSON response from Zebu ${endpoint} (HTTP ${res.status})`, 'INVALID_RESPONSE', text.slice(0, 300));
            }
            if (!Array.isArray(parsed) && typeof parsed === 'object' && parsed !== null) {
                const obj = parsed;
                const emsg = (obj.emsg ?? '').toLowerCase();
                if (obj.stat === 'Not_Ok' &&
                    (emsg.includes('session expired') || emsg.includes('invalid session') || emsg.includes('session key'))) {
                    throw new ZebuApiError(obj.emsg ?? 'Zebu session expired', 'AUTH_EXPIRED', parsed);
                }
                if ((res.status === 401 || res.status === 403) && !obj.emsg) {
                    throw new ZebuApiError(`Zebu API authentication rejected (${res.status}) on ${endpoint}`, 'AUTH_EXPIRED', parsed);
                }
                if (res.status >= 400 && obj.emsg && endpoint !== 'QuickAuth') {
                    throw new ZebuApiError(obj.emsg, res.status === 401 || res.status === 403 ? 'AUTH_EXPIRED' : 'BROKER_REJECTED', parsed);
                }
            }
            return parsed;
        }
        catch (err) {
            if (err instanceof ZebuApiError) {
                throw err;
            }
            if (err instanceof Error && err.name === 'AbortError') {
                logger.warn({ endpoint, timeoutMs: this.timeoutMs }, 'Zebu API request timed out');
                throw new ZebuApiError(`Zebu API request timed out after ${this.timeoutMs}ms on ${endpoint}`, 'TIMEOUT');
            }
            logger.error({ endpoint, err }, 'Zebu API network failure');
            throw new ZebuApiError(`Zebu API network error on ${endpoint}: ${err instanceof Error ? err.message : String(err)}`, 'NETWORK');
        }
        finally {
            clearTimeout(timer);
        }
    }
    async generateAccessToken(params) {
        const uid = params.uid.trim().toUpperCase();
        const oauthClientId = params.oauthClientId.trim();
        const apiSecret = params.apiSecret.trim();
        const code = params.code.trim();
        const checksum = sha256Hex(`${oauthClientId}${apiSecret}${code}`);
        const prevMode = this.authMode;
        this.authMode = 'OAUTH_BEARER';
        try {
            return await this.postNoren('GenAcsTok', {
                code,
                checksum,
                uid,
            });
        }
        catch (err) {
            this.authMode = prevMode;
            throw err;
        }
    }
    async quickAuth(params) {
        this.authMode = 'LEGACY_NOREN';
        // Noren OMS / Zebu MYNT requires uppercase Client ID (uid) and Vendor Code (vc)
        const uid = params.uid.trim().toUpperCase();
        const vc = params.vc.trim().toUpperCase();
        const jData = {
            apkversion: params.apkversion ?? env.ZEBU_APK_VERSION,
            uid,
            pwd: sha256Hex(params.pwd),
            factor2: resolveTotp(params.factor2),
            vc,
            appkey: sha256Hex(`${uid}|${params.apiKey.trim()}`),
            imei: params.imei?.trim() || 'abc1234',
            source: params.source ?? env.ZEBU_SOURCE,
        };
        return this.postNoren('QuickAuth', jData);
    }
    async getUserDetails(uid, jKey) {
        return this.postNoren('UserDetails', { uid }, jKey);
    }
    async getLimits(uid, actid, jKey) {
        return this.postNoren('Limits', { uid, actid }, jKey);
    }
    async searchScrip(uid, exch, stext, jKey) {
        return this.postNoren('SearchScrip', { uid, exch, stext }, jKey);
    }
    async getSecurityInfo(uid, exch, token, jKey) {
        return this.postNoren('GetSecurityInfo', { uid, exch, token }, jKey);
    }
    async getOptionChain(uid, exch, tsym, strprc, cnt, jKey) {
        return this.postNoren('GetOptionChain', { uid, exch, tsym, strprc, cnt: String(cnt) }, jKey);
    }
    async getQuotes(uid, exch, token, jKey) {
        return this.postNoren('GetQuotes', { uid, exch, token }, jKey);
    }
    async getTPSeries(uid, exch, token, stEpochSec, etEpochSec, intrv, jKey) {
        const res = await this.postNoren('TPSeries', {
            uid,
            exch,
            token,
            st: String(Math.floor(stEpochSec)),
            et: String(Math.floor(etEpochSec)),
            intrv,
        }, jKey);
        if (Array.isArray(res))
            return res;
        if (res && res.stat === 'Not_Ok') {
            logger.warn({ exch, token, emsg: res.emsg }, 'TPSeries returned Not_Ok');
            return [];
        }
        return [];
    }
    async placeOrder(params, jKey) {
        await this.orderRateLimiter.acquire();
        return this.postNoren('PlaceOrder', {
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
        }, jKey);
    }
    async modifyOrder(params, jKey) {
        await this.orderRateLimiter.acquire();
        return this.postNoren('ModifyOrder', {
            uid: params.uid,
            exch: params.exch,
            norenordno: params.norenordno,
            tsym: params.tsym,
            qty: params.qty,
            prctyp: params.prctyp,
            prc: params.prc,
            ...(params.trgprc ? { trgprc: params.trgprc } : {}),
            ...(params.prd ? { prd: params.prd } : {}),
            ...(params.ret ? { ret: params.ret } : {}),
        }, jKey);
    }
    async cancelOrder(uid, norenordno, jKey) {
        await this.orderRateLimiter.acquire();
        return this.postNoren('CancelOrder', { uid, norenordno }, jKey);
    }
    async getOrderBook(uid, jKey) {
        const res = await this.postNoren('OrderBook', { uid }, jKey);
        if (Array.isArray(res))
            return res;
        // Noren returns { stat: "Not_Ok", emsg: "no data" } when order book is empty
        if (res?.emsg?.toLowerCase().includes('no data'))
            return [];
        throw new ZebuApiError(res?.emsg ?? 'Failed to fetch OrderBook', 'BROKER_REJECTED', res);
    }
    async getSingleOrderHistory(uid, norenordno, jKey) {
        const res = await this.postNoren('SingleOrdHist', { uid, norenordno }, jKey);
        if (Array.isArray(res))
            return res;
        if (res?.emsg?.toLowerCase().includes('no data'))
            return [];
        throw new ZebuApiError(res?.emsg ?? 'Failed to fetch SingleOrdHist', 'BROKER_REJECTED', res);
    }
    async getTradeBook(uid, actid, jKey) {
        const res = await this.postNoren('TradeBook', { uid, actid }, jKey);
        if (Array.isArray(res))
            return res;
        if (res?.emsg?.toLowerCase().includes('no data'))
            return [];
        throw new ZebuApiError(res?.emsg ?? 'Failed to fetch TradeBook', 'BROKER_REJECTED', res);
    }
    async getPositionBook(uid, actid, jKey) {
        const res = await this.postNoren('PositionBook', { uid, actid }, jKey);
        if (Array.isArray(res))
            return res;
        if (res?.emsg?.toLowerCase().includes('no data'))
            return [];
        throw new ZebuApiError(res?.emsg ?? 'Failed to fetch PositionBook', 'BROKER_REJECTED', res);
    }
}
//# sourceMappingURL=client.js.map