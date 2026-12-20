import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
/**
 * Zebu MYNT NorenWSTP WebSocket client with:
 * - Connect & session auth (t: "c" -> t: "ck")
 * - Touchline subscriptions (t: "t") & automatic restoration on reconnect
 * - Heartbeat monitoring (t: "h" -> t: "hk")
 * - Delta tick merging, duplicate-tick & out-of-order timestamp protection
 * - Stale-feed detection
 * - Order update stream (t: "om")
 */
export class ZebuMarketWebSocket extends EventEmitter {
    wsUrl;
    ws = null;
    auth = null;
    isConnected = false;
    isAuthenticated = false;
    manualClose = false;
    subscriptions = new Set(); // "EXCH|TOKEN"
    touchlineCache = new Map();
    lastTickEpochByKey = new Map();
    lastTickSignatureByKey = new Map();
    heartbeatTimer = null;
    staleCheckTimer = null;
    reconnectTimer = null;
    reconnectAttempts = 0;
    lastHeartbeatAckAt = 0;
    lastMessageAt = 0;
    lastMarketTickAt = null;
    feedStale = true;
    constructor(wsUrl = env.ZEBU_WS_URL) {
        super();
        this.wsUrl = wsUrl;
    }
    getStatus() {
        return {
            connected: this.isConnected && this.isAuthenticated,
            authenticated: this.isAuthenticated,
            stale: this.feedStale,
            lastMarketTickAt: this.lastMarketTickAt,
            subscriptionCount: this.subscriptions.size,
            reconnectAttempts: this.reconnectAttempts,
        };
    }
    connect(auth) {
        this.auth = auth;
        this.manualClose = false;
        this.cleanupSocket();
        const isOAuth = auth.authMode === 'OAUTH_BEARER';
        const targetUrl = isOAuth ? 'wss://go.mynt.in/NorenWSAPI/' : this.wsUrl;
        logger.info({ wsUrl: targetUrl, uid: auth.uid, authMode: auth.authMode ?? 'LEGACY_NOREN' }, 'Connecting to Zebu WebSocket');
        this.ws = new WebSocket(targetUrl);
        this.ws.on('open', () => {
            this.isConnected = true;
            this.reconnectAttempts = 0;
            this.lastMessageAt = Date.now();
            this.lastHeartbeatAckAt = Date.now();
            if (isOAuth) {
                this.sendJson({
                    t: 'a',
                    uid: auth.uid,
                    actid: auth.actid,
                    source: env.ZEBU_SOURCE,
                    accesstoken: auth.susertoken,
                });
            }
            else {
                this.sendJson({
                    t: 'c',
                    uid: auth.uid,
                    actid: auth.actid,
                    source: env.ZEBU_SOURCE,
                    susertoken: auth.susertoken,
                });
            }
        });
        this.ws.on('message', (data) => {
            this.lastMessageAt = Date.now();
            try {
                const msg = JSON.parse(data.toString());
                this.handleMessage(msg);
            }
            catch (err) {
                logger.warn({ err }, 'Failed to parse Zebu WebSocket frame');
            }
        });
        this.ws.on('close', (code, reason) => {
            const wasAuth = this.isAuthenticated;
            this.isConnected = false;
            this.isAuthenticated = false;
            this.stopTimers();
            this.markStale(true);
            logger.warn({ code, reason: reason.toString() }, 'Zebu WebSocket closed');
            if (wasAuth) {
                this.emit('disconnected', { code, reason: reason.toString() });
            }
            if (!this.manualClose) {
                this.scheduleReconnect();
            }
        });
        this.ws.on('error', (err) => {
            logger.error({ err }, 'Zebu WebSocket error');
            this.emit('error_event', err);
        });
    }
    disconnect() {
        this.manualClose = true;
        this.stopTimers();
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.cleanupSocket();
        this.isConnected = false;
        this.isAuthenticated = false;
        this.markStale(true);
    }
    subscribe(exchange, token) {
        const key = `${exchange}|${token}`;
        this.subscriptions.add(key);
        if (this.isAuthenticated) {
            this.sendJson({ t: 't', k: key });
        }
    }
    unsubscribe(exchange, token) {
        const key = `${exchange}|${token}`;
        this.subscriptions.delete(key);
        if (this.isAuthenticated) {
            this.sendJson({ t: 'u', k: key });
        }
    }
    restoreSubscriptions() {
        if (this.subscriptions.size === 0)
            return;
        const keys = Array.from(this.subscriptions).join('#');
        logger.info({ count: this.subscriptions.size }, 'Restoring Zebu WebSocket subscriptions');
        this.sendJson({ t: 't', k: keys });
    }
    handleMessage(msg) {
        const t = msg.t;
        if (!t)
            return;
        if (t === 'ck' || t === 'ak') {
            const status = String(msg.s ?? '').toLowerCase();
            if (status === 'ok') {
                this.isAuthenticated = true;
                this.lastHeartbeatAckAt = Date.now();
                logger.info('Zebu WebSocket authenticated');
                this.startTimers();
                this.restoreSubscriptions();
                this.emit('connected');
            }
            else {
                logger.error({ msg }, 'Zebu WebSocket authentication failed');
                this.emit('auth_failed', msg);
                this.disconnect();
            }
            return;
        }
        if (t === 'hk') {
            this.lastHeartbeatAckAt = Date.now();
            return;
        }
        if (t === 'om') {
            this.emit('order_update', msg);
            return;
        }
        if (t === 'tk' || t === 'tf') {
            this.processTouchlineFrame(msg);
        }
    }
    /**
     * Merges delta touchline frames, rejects out-of-order or duplicate ticks,
     * validates timestamps, and emits normalized ticks.
     */
    processTouchlineFrame(msg) {
        const e = String(msg.e ?? '');
        const tk = String(msg.tk ?? '');
        if (!e || !tk)
            return;
        const frameFt = msg.ft !== undefined ? String(msg.ft) : undefined;
        const key = `${e}|${tk}`;
        const prev = this.touchlineCache.get(key) ?? { e, tk };
        const merged = {
            ...prev,
            ...(msg.ts !== undefined ? { ts: String(msg.ts) } : {}),
            ...(msg.lp !== undefined ? { lp: String(msg.lp) } : {}),
            ...(msg.o !== undefined ? { o: String(msg.o) } : {}),
            ...(msg.h !== undefined ? { h: String(msg.h) } : {}),
            ...(msg.l !== undefined ? { l: String(msg.l) } : {}),
            ...(msg.c !== undefined ? { c: String(msg.c) } : {}),
            ...(msg.v !== undefined ? { v: String(msg.v) } : {}),
            ...(frameFt !== undefined ? { ft: frameFt } : {}),
        };
        this.touchlineCache.set(key, merged);
        if (!merged.lp || Number.isNaN(Number(merged.lp)) || Number(merged.lp) <= 0) {
            return;
        }
        const now = new Date();
        let exchEpochMs = now.getTime();
        if (frameFt && /^\d+$/.test(frameFt)) {
            const parsedSec = Number(frameFt);
            // Sanity check: epoch seconds between 2020 and 2100
            if (parsedSec > 1_577_836_800 && parsedSec < 4_102_444_800) {
                exchEpochMs = parsedSec * 1000;
            }
        }
        // Out-of-order tick protection
        const lastEpoch = this.lastTickEpochByKey.get(key) ?? 0;
        if (exchEpochMs < lastEpoch) {
            return;
        }
        // Duplicate tick protection (same timestamp, same LTP, same volume)
        const signature = `${exchEpochMs}:${merged.lp}:${merged.v ?? ''}`;
        if (this.lastTickSignatureByKey.get(key) === signature) {
            return;
        }
        this.lastTickEpochByKey.set(key, exchEpochMs);
        this.lastTickSignatureByKey.set(key, signature);
        this.lastMarketTickAt = now;
        this.markStale(false);
        const tick = {
            exchange: e,
            token: tk,
            tradingSymbol: merged.ts,
            ltp: merged.lp,
            open: merged.o,
            high: merged.h,
            low: merged.l,
            prevClose: merged.c,
            volume: merged.v ? Number(merged.v) : undefined,
            exchangeTimestamp: new Date(exchEpochMs),
            receivedAt: now,
        };
        this.emit('tick', tick);
    }
    startTimers() {
        this.stopTimers();
        this.heartbeatTimer = setInterval(() => {
            if (!this.isAuthenticated || !this.ws)
                return;
            const sinceAck = Date.now() - Math.max(this.lastHeartbeatAckAt, this.lastMessageAt);
            if (sinceAck > env.WS_HEARTBEAT_INTERVAL_MS * 2) {
                logger.warn({ sinceAck }, 'Zebu WebSocket heartbeat timeout; forcing reconnect');
                this.ws.terminate();
                return;
            }
            this.sendJson({ t: 'h' });
        }, env.WS_HEARTBEAT_INTERVAL_MS);
        this.staleCheckTimer = setInterval(() => {
            if (!this.lastMarketTickAt) {
                this.markStale(true);
                return;
            }
            const ageMs = Date.now() - this.lastMarketTickAt.getTime();
            if (ageMs > env.STALE_FEED_THRESHOLD_MS) {
                this.markStale(true);
            }
        }, 3000);
    }
    stopTimers() {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        if (this.staleCheckTimer) {
            clearInterval(this.staleCheckTimer);
            this.staleCheckTimer = null;
        }
    }
    markStale(isStale) {
        if (this.feedStale !== isStale) {
            this.feedStale = isStale;
            this.emit('stale_change', isStale);
        }
    }
    scheduleReconnect() {
        if (this.reconnectTimer || !this.auth)
            return;
        this.reconnectAttempts += 1;
        const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(this.reconnectAttempts, 5)));
        logger.info({ delayMs, attempt: this.reconnectAttempts }, 'Scheduling Zebu WebSocket reconnect');
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.auth && !this.manualClose) {
                this.connect(this.auth);
            }
        }, delayMs);
    }
    sendJson(payload) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(payload));
        }
    }
    cleanupSocket() {
        if (this.ws) {
            this.ws.removeAllListeners();
            try {
                this.ws.terminate();
            }
            catch {
                // ignore
            }
            this.ws = null;
        }
    }
}
//# sourceMappingURL=websocket.js.map