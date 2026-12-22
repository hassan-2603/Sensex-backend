import { Router } from 'express';
import { z } from 'zod';
import { auditLogger } from '../services/audit/auditLogger.js';
const accountSlotSchema = z.coerce.number().int().min(1).max(4).optional();
const connectSchema = z.object({
    accountSlot: accountSlotSchema,
    clientId: z.string().min(2, 'Client ID is required'),
    password: z.string().min(1, 'Trading password is required'),
    apiKey: z.string().min(4, 'Base API Key / App Key is required'),
    vendorCode: z.string().min(2, 'Vendor Code is required'),
    totpMode: z.enum(['SECRET', 'MANUAL_OTP']),
    totpSecret: z.string().optional(),
    totpCode: z.string().optional(),
    imei: z.string().optional(),
});
const oauthConnectSchema = z.object({
    accountSlot: accountSlotSchema,
    clientId: z.string().min(2, 'Client ID is required'),
    oauthClientId: z.string().min(2, 'OAuth Client ID (e.g. YOURID_U) is required'),
    apiSecret: z.string().min(8, 'API Secret from go.mynt.in is required'),
    authCode: z.string().min(4, 'Authorization code from Zebu login redirect is required'),
});
const saveCredentialsSchema = z.object({
    accountSlot: accountSlotSchema,
    accountLabel: z.string().min(1).max(40).optional(),
    executionEnabled: z.boolean().optional(),
    clientId: z.string().min(2, 'Client ID is required'),
    vendorCode: z.string().min(2).optional(),
    imei: z.string().optional(),
    password: z.string().min(1).optional(),
    apiKey: z.string().min(4).optional(),
    apiSecret: z.string().min(4).optional(),
    totpSecret: z.string().optional(),
    triggerLogin: z.boolean().optional(),
});
const toggleAccountSchema = z.object({
    accountSlot: z.coerce.number().int().min(1).max(4),
    executionEnabled: z.boolean(),
});
export function createBrokerRouter(accountManager, marketData, hub, onClearPendingAutoLogin) {
    const router = Router();
    router.post('/credentials', async (req, res) => {
        const parsed = saveCredentialsSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid credentials payload', details: parsed.error.flatten() });
            return;
        }
        const slot = accountManager.normalizeSlot(parsed.data.accountSlot);
        const zebuAccount = accountManager.getAccount(slot);
        try {
            const apiKey = parsed.data.apiKey ?? parsed.data.apiSecret;
            const saved = await zebuAccount.saveCredentials({
                accountSlot: slot,
                accountLabel: parsed.data.accountLabel,
                executionEnabled: parsed.data.executionEnabled,
                clientId: parsed.data.clientId,
                vendorCode: parsed.data.vendorCode,
                imei: parsed.data.imei,
                password: parsed.data.password,
                apiKey,
                totpSecret: parsed.data.totpSecret,
            });
            await auditLogger.log('SUCCESS', 'AUTH', `[ACC ${slot}] Encrypted broker credentials stored for ${saved.clientIdMasked}`);
            if (parsed.data.triggerLogin) {
                await zebuAccount.autoLoginFromSavedCredentials('CREDENTIALS_SAVE_TRIGGER');
                onClearPendingAutoLogin?.();
                try {
                    if (!marketData.getMarketStatus().connected) {
                        await marketData.startLiveMarketData();
                    }
                }
                catch (mdErr) {
                    await auditLogger.log('WARNING', 'MARKET', `[ACC ${slot}] Credentials saved & authenticated, but market-data startup warning: ${mdErr instanceof Error ? mdErr.message : String(mdErr)}`);
                }
            }
            const aggregated = await accountManager.getAggregatedPublicStatus();
            hub.broadcast({ type: 'ZEBU_STATUS', data: aggregated });
            res.json({ ...saved, status: aggregated.accounts[slot - 1], aggregated });
        }
        catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to store broker credentials';
            await auditLogger.log('ERROR', 'AUTH', `[ACC ${slot}] Failed to save encrypted broker credentials: ${message}`);
            res.status(400).json({ error: message });
        }
    });
    return router;
}
export function createZebuRouter(accountManager, marketData, hub, onClearPendingAutoLogin) {
    const router = Router();
    router.get('/status', async (req, res) => {
        try {
            const slotParam = req.query.slot ? Number(req.query.slot) : undefined;
            if (slotParam && [1, 2, 3, 4].includes(slotParam)) {
                const status = await accountManager.getAccount(slotParam).getPublicStatus();
                res.json(status);
                return;
            }
            const aggregated = await accountManager.getAggregatedPublicStatus();
            res.json(aggregated);
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to get Zebu status' });
        }
    });
    router.post('/connect', async (req, res) => {
        const parsed = connectSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid credentials payload', details: parsed.error.flatten() });
            return;
        }
        const slot = accountManager.normalizeSlot(parsed.data.accountSlot);
        const zebuAccount = accountManager.getAccount(slot);
        try {
            const slotStatus = await zebuAccount.connect({ ...parsed.data, accountSlot: slot });
            onClearPendingAutoLogin?.();
            await auditLogger.log('SUCCESS', 'AUTH', `[ACC ${slot}] Zebu MYNT authenticated (${slotStatus.clientIdMasked ?? 'ZEBU_MYNT'})`);
            // Start shared live market data stream if not already running (or switched to active slot)
            try {
                if (!marketData.getMarketStatus().connected) {
                    await marketData.startLiveMarketData();
                }
            }
            catch (mdErr) {
                await auditLogger.log('WARNING', 'MARKET', `[ACC ${slot}] Zebu connected, but initial market-data setup returned a warning: ${mdErr instanceof Error ? mdErr.message : String(mdErr)}`);
            }
            const aggregated = await accountManager.getAggregatedPublicStatus();
            hub.broadcast({ type: 'ZEBU_STATUS', data: aggregated });
            res.json(aggregated);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : 'Zebu authentication failed';
            await auditLogger.log('ERROR', 'AUTH', `[ACC ${slot}] Zebu authentication failed: ${message}`);
            res.status(401).json({ error: message });
        }
    });
    router.post('/oauth/connect', async (req, res) => {
        const parsed = oauthConnectSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid OAuth payload', details: parsed.error.flatten() });
            return;
        }
        const slot = accountManager.normalizeSlot(parsed.data.accountSlot);
        const zebuAccount = accountManager.getAccount(slot);
        try {
            const slotStatus = await zebuAccount.connectOAuth({ ...parsed.data, accountSlot: slot });
            onClearPendingAutoLogin?.();
            await auditLogger.log('SUCCESS', 'AUTH', `[ACC ${slot}] Zebu MYNT OAuth 2.0 authenticated (${slotStatus.clientIdMasked ?? 'ZEBU_MYNT'})`);
            try {
                if (!marketData.getMarketStatus().connected) {
                    await marketData.startLiveMarketData();
                }
            }
            catch (mdErr) {
                await auditLogger.log('WARNING', 'MARKET', `[ACC ${slot}] Zebu OAuth connected, but initial market-data setup returned a warning: ${mdErr instanceof Error ? mdErr.message : String(mdErr)}`);
            }
            const aggregated = await accountManager.getAggregatedPublicStatus();
            hub.broadcast({ type: 'ZEBU_STATUS', data: aggregated });
            res.json(aggregated);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : 'Zebu OAuth authentication failed';
            await auditLogger.log('ERROR', 'AUTH', `[ACC ${slot}] Zebu OAuth authentication failed: ${message}`);
            res.status(401).json({ error: message });
        }
    });
    router.post('/disconnect', async (req, res) => {
        const slot = accountManager.normalizeSlot(req.body?.accountSlot ?? (req.query.slot ? Number(req.query.slot) : 1));
        const zebuAccount = accountManager.getAccount(slot);
        try {
            onClearPendingAutoLogin?.();
            await zebuAccount.disconnect();
            await auditLogger.log('WARNING', 'AUTH', `[ACC ${slot}] Zebu MYNT account disconnected by user`);
            if (!accountManager.hasAnyActiveSession()) {
                marketData.zebuWs.disconnect();
            }
            else {
                // Re-anchor market data WS onto the next remaining connected account cleanly if needed
                try {
                    await marketData.startLiveMarketData();
                }
                catch {
                    // non-fatal
                }
            }
            const aggregated = await accountManager.getAggregatedPublicStatus();
            hub.broadcast({ type: 'ZEBU_STATUS', data: aggregated });
            res.json(aggregated);
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to disconnect Zebu' });
        }
    });
    router.post('/refresh-margin', async (req, res) => {
        try {
            const slotRaw = req.body?.accountSlot ?? (req.query.slot ? Number(req.query.slot) : undefined);
            if (slotRaw && [1, 2, 3, 4].includes(Number(slotRaw))) {
                const slot = accountManager.normalizeSlot(Number(slotRaw));
                const margin = await accountManager.getAccount(slot).refreshMargin();
                const aggregated = await accountManager.getAggregatedPublicStatus();
                hub.broadcast({ type: 'ZEBU_STATUS', data: aggregated });
                res.json({ availableMargin: margin?.toFixed(2) ?? null, status: aggregated });
                return;
            }
            await accountManager.refreshAllMargins();
            const aggregated = await accountManager.getAggregatedPublicStatus();
            hub.broadcast({ type: 'ZEBU_STATUS', data: aggregated });
            res.json({ availableMargin: aggregated.availableMargin, status: aggregated });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to refresh margin' });
        }
    });
    router.post('/toggle', async (req, res) => {
        const parsed = toggleAccountSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid toggle payload', details: parsed.error.flatten() });
            return;
        }
        const slot = accountManager.normalizeSlot(parsed.data.accountSlot);
        try {
            await accountManager.getAccount(slot).setExecutionEnabled(parsed.data.executionEnabled);
            await auditLogger.log('INFO', 'AUTH', `[ACC ${slot}] Parallel execution ${parsed.data.executionEnabled ? 'ENABLED' : 'DISABLED'} by user`);
            const aggregated = await accountManager.getAggregatedPublicStatus();
            hub.broadcast({ type: 'ZEBU_STATUS', data: aggregated });
            res.json(aggregated);
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to toggle account execution' });
        }
    });
    return router;
}
//# sourceMappingURL=zebu.routes.js.map