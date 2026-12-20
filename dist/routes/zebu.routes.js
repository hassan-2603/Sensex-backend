import { Router } from 'express';
import { z } from 'zod';
import { auditLogger } from '../services/audit/auditLogger.js';
const connectSchema = z.object({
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
    clientId: z.string().min(2, 'Client ID is required'),
    oauthClientId: z.string().min(2, 'OAuth Client ID (e.g. YOURID_U) is required'),
    apiSecret: z.string().min(8, 'API Secret from go.mynt.in is required'),
    authCode: z.string().min(4, 'Authorization code from Zebu login redirect is required'),
});
const saveCredentialsSchema = z.object({
    clientId: z.string().min(2, 'Client ID is required'),
    vendorCode: z.string().min(2).optional(),
    imei: z.string().optional(),
    password: z.string().min(1).optional(),
    apiKey: z.string().min(4).optional(),
    apiSecret: z.string().min(4).optional(),
    totpSecret: z.string().optional(),
    triggerLogin: z.boolean().optional(),
});
export function createBrokerRouter(zebuAccount, marketData, hub, onClearPendingAutoLogin) {
    const router = Router();
    router.post('/credentials', async (req, res) => {
        const parsed = saveCredentialsSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid credentials payload', details: parsed.error.flatten() });
            return;
        }
        try {
            const apiKey = parsed.data.apiKey ?? parsed.data.apiSecret;
            const saved = await zebuAccount.saveCredentials({
                clientId: parsed.data.clientId,
                vendorCode: parsed.data.vendorCode,
                imei: parsed.data.imei,
                password: parsed.data.password,
                apiKey,
                totpSecret: parsed.data.totpSecret,
            });
            await auditLogger.log('SUCCESS', 'AUTH', `Encrypted broker credentials stored for ${saved.clientIdMasked}`);
            let status = await zebuAccount.getPublicStatus();
            if (parsed.data.triggerLogin) {
                status = await zebuAccount.autoLoginFromSavedCredentials('CREDENTIALS_SAVE_TRIGGER');
                onClearPendingAutoLogin?.();
                try {
                    await marketData.startLiveMarketData();
                }
                catch (mdErr) {
                    await auditLogger.log('WARNING', 'MARKET', `Credentials saved & authenticated, but market-data startup warning: ${mdErr instanceof Error ? mdErr.message : String(mdErr)}`);
                }
                hub.broadcast({ type: 'ZEBU_STATUS', data: status });
            }
            res.json({ ...saved, status });
        }
        catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to store broker credentials';
            await auditLogger.log('ERROR', 'AUTH', `Failed to save encrypted broker credentials: ${message}`);
            res.status(400).json({ error: message });
        }
    });
    return router;
}
export function createZebuRouter(zebuAccount, marketData, hub, onClearPendingAutoLogin) {
    const router = Router();
    router.get('/status', async (_req, res) => {
        try {
            const status = await zebuAccount.getPublicStatus();
            res.json(status);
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
        try {
            const status = await zebuAccount.connect(parsed.data);
            onClearPendingAutoLogin?.();
            await auditLogger.log('SUCCESS', 'AUTH', `Zebu MYNT authenticated (${status.brokerName ?? 'ZEBU_MYNT'})`);
            // Automatically start live market data stream after verified authentication
            try {
                await marketData.startLiveMarketData();
            }
            catch (mdErr) {
                await auditLogger.log('WARNING', 'MARKET', `Zebu connected, but initial market-data setup returned a warning: ${mdErr instanceof Error ? mdErr.message : String(mdErr)}`);
            }
            hub.broadcast({ type: 'ZEBU_STATUS', data: status });
            res.json(status);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : 'Zebu authentication failed';
            await auditLogger.log('ERROR', 'AUTH', `Zebu authentication failed: ${message}`);
            res.status(401).json({ error: message });
        }
    });
    router.post('/oauth/connect', async (req, res) => {
        const parsed = oauthConnectSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid OAuth payload', details: parsed.error.flatten() });
            return;
        }
        try {
            const status = await zebuAccount.connectOAuth(parsed.data);
            onClearPendingAutoLogin?.();
            await auditLogger.log('SUCCESS', 'AUTH', `Zebu MYNT OAuth 2.0 authenticated (${status.brokerName ?? 'ZEBU_MYNT'})`);
            try {
                await marketData.startLiveMarketData();
            }
            catch (mdErr) {
                await auditLogger.log('WARNING', 'MARKET', `Zebu OAuth connected, but initial market-data setup returned a warning: ${mdErr instanceof Error ? mdErr.message : String(mdErr)}`);
            }
            hub.broadcast({ type: 'ZEBU_STATUS', data: status });
            res.json(status);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : 'Zebu OAuth authentication failed';
            await auditLogger.log('ERROR', 'AUTH', `Zebu OAuth authentication failed: ${message}`);
            res.status(401).json({ error: message });
        }
    });
    router.post('/disconnect', async (_req, res) => {
        try {
            onClearPendingAutoLogin?.();
            marketData.zebuWs.disconnect();
            const status = await zebuAccount.disconnect();
            await auditLogger.log('WARNING', 'AUTH', 'Zebu MYNT account disconnected by user');
            hub.broadcast({ type: 'ZEBU_STATUS', data: status });
            res.json(status);
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to disconnect Zebu' });
        }
    });
    router.post('/refresh-margin', async (_req, res) => {
        try {
            const margin = await zebuAccount.refreshMargin();
            const status = await zebuAccount.getPublicStatus();
            hub.broadcast({ type: 'ZEBU_STATUS', data: status });
            res.json({ availableMargin: margin?.toFixed(2) ?? null, status });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to refresh margin' });
        }
    });
    return router;
}
//# sourceMappingURL=zebu.routes.js.map