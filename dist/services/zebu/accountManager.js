import { prisma } from '../../db/prisma.js';
import { Decimal } from '../../utils/decimal.js';
import { ZebuRestClient } from './client.js';
import { ACCOUNT_SLOTS, ZebuAccountService, } from './service.js';
/**
 * Coordinates 4 independent Zebu MYNT accounts (Account 1..Account 4), each with its own
 * REST client, credentials, encrypted session, authMode, and independent execution state.
 */
export class ZebuAccountManager {
    accounts = new Map();
    constructor(clientFactory = () => new ZebuRestClient()) {
        for (const slot of ACCOUNT_SLOTS) {
            this.accounts.set(slot, new ZebuAccountService(clientFactory(slot), slot, `Account ${slot}`));
        }
    }
    normalizeSlot(slot) {
        if (slot === 2 || slot === 3 || slot === 4)
            return slot;
        return 1;
    }
    getAccount(slot) {
        return this.accounts.get(this.normalizeSlot(slot));
    }
    getClient(slot) {
        return this.getAccount(slot).getClient();
    }
    getAllAccounts() {
        return ACCOUNT_SLOTS.map((slot) => this.accounts.get(slot));
    }
    /**
     * Returns all enabled accounts that currently hold a verified connected Zebu session.
     */
    getConnectedEnabledAccounts() {
        return this.getAllAccounts().filter((acc) => acc.isExecutionEnabled() && acc.getActiveSession() !== null);
    }
    /**
     * Returns all accounts that currently hold a verified connected Zebu session (even if toggled disabled for new entries).
     */
    getAllConnectedAccounts() {
        return this.getAllAccounts().filter((acc) => acc.getActiveSession() !== null);
    }
    /**
     * Returns the accounts eligible to participate in order execution for the given trading mode:
     * - PAPER: all enabled accounts that have stored credentials or active sessions (always including Account 1 fallback).
     * - LIVE_AUTO / LIVE_MANUAL: all enabled accounts across slots 1..4 (each is validated/executed independently;
     *   if e.g. only Account 1 is configured while 2..4 have no credentials yet, unconfigured empty slots without
     *   stored credentials or session are ignored so single-account setups behave 100% identically, while any
     *   configured/enabled slot that is disconnected reports an independent per-account skip without blocking others).
     */
    async getExecutableAccounts(tradingMode) {
        const creds = await prisma.brokerCredentials.findMany({ where: { isActive: true } });
        const configuredSlots = new Set(creds.map((c) => c.accountSlot));
        const eligible = [];
        for (const acc of this.getAllAccounts()) {
            const hasSession = acc.getActiveSession() !== null;
            const isConfigured = configuredSlots.has(acc.accountSlot) || hasSession;
            if (tradingMode === 'PAPER') {
                if (acc.isExecutionEnabled() && (isConfigured || acc.accountSlot === 1)) {
                    eligible.push(acc);
                }
            }
            else {
                if (acc.isExecutionEnabled() && (isConfigured || acc.accountSlot === 1)) {
                    eligible.push(acc);
                }
            }
        }
        return eligible;
    }
    /**
     * Returns the best available active Zebu session + isolated REST client for market-data feeds & option chain.
     * Falls back seamlessly to Accounts 2, 3, or 4 if Account 1 is disconnected.
     */
    getMarketDataSession() {
        for (const slot of ACCOUNT_SLOTS) {
            const acc = this.accounts.get(slot);
            const sess = acc.getActiveSession();
            if (sess) {
                return { accountSlot: slot, session: sess, client: acc.getClient() };
            }
        }
        return null;
    }
    getActiveSession(slot = 1) {
        return this.getAccount(slot).getActiveSession();
    }
    hasAnyActiveSession() {
        return this.getAllAccounts().some((acc) => acc.getActiveSession() !== null);
    }
    async restoreOrReauthenticateAll() {
        const results = await Promise.allSettled(this.getAllAccounts().map((acc) => acc.restoreOrReauthenticate()));
        const restored = [];
        for (const res of results) {
            if (res.status === 'fulfilled' && res.value) {
                restored.push(res.value);
            }
        }
        return restored;
    }
    async refreshAllMargins() {
        await Promise.allSettled(this.getAllConnectedAccounts().map((acc) => acc.refreshMargin()));
    }
    async getAggregatedPublicStatus() {
        const accounts = await Promise.all(this.getAllAccounts().map((acc) => acc.getPublicStatus()));
        const connected = accounts.filter((a) => a.connectionStatus === 'CONNECTED');
        const primary = connected[0] ?? accounts[0];
        let totalMargin = new Decimal(0);
        let hasAnyMargin = false;
        for (const acc of connected) {
            if (acc.availableMargin !== null) {
                hasAnyMargin = true;
                totalMargin = totalMargin.plus(new Decimal(acc.availableMargin));
            }
        }
        const totalStr = hasAnyMargin ? totalMargin.toFixed(2) : null;
        const enabledCount = accounts.filter((a) => a.executionEnabled !== false && (a.hasStoredCredentials || a.connectionStatus === 'CONNECTED' || a.accountSlot === 1)).length;
        return {
            ...primary,
            connectionStatus: connected.length > 0 ? 'CONNECTED' : primary.connectionStatus,
            availableMargin: totalStr,
            totalAvailableMargin: totalStr,
            connectedCount: connected.length,
            enabledCount,
            accounts,
        };
    }
}
//# sourceMappingURL=accountManager.js.map