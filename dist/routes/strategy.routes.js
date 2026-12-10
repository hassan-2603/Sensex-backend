import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db/prisma.js';
import { auditLogger } from '../services/audit/auditLogger.js';
const updateConfigSchema = z.object({
    tradingMode: z.enum(['PAPER', 'LIVE_MANUAL', 'LIVE_AUTO']).optional(),
    parityStrikePolicy: z.enum(['FIXED_0915_ATM', 'DYNAMIC_ATM_PER_MINUTE']).optional(),
    parityPolicyConfirmed: z.boolean().optional(),
    lotSizeConfirmed: z.boolean().optional(),
    confirmedLotSize: z.number().int().positive().nullable().optional(),
    numberOfLots: z.number().int().min(1).max(100).optional(),
    maxQuantityLimit: z.number().int().min(1).optional(),
    maxDailyLossLimit: z.number().positive().optional(),
    maxOrderValueLimit: z.number().positive().optional(),
    productType: z.enum(['M', 'I']).optional(),
    executionOrderPolicy: z
        .enum(['MARKETABLE_LIMIT_WITH_MARKET_FALLBACK', 'MARKET_ONLY', 'LIMIT_ONLY'])
        .optional(),
    marketableLimitBufferPct: z.number().min(0.1).max(10).optional(),
    newEntriesEnabled: z.boolean().optional(),
    liveAutoExplicitConfirm: z.boolean().optional(),
});
export function createStrategyRouter(engine, zebuAccount, marketData, capitalService) {
    const router = Router();
    router.get('/status', async (_req, res) => {
        try {
            const snapshot = await engine.getSnapshot();
            res.json(snapshot);
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch strategy status' });
        }
    });
    router.get('/config', async (_req, res) => {
        try {
            await engine.ensureConfigAndTodayState();
            const config = await prisma.strategyConfigurations.findUnique({
                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            });
            res.json(config);
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch strategy config' });
        }
    });
    router.put('/config', async (req, res) => {
        const parsed = updateConfigSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid configuration payload', details: parsed.error.flatten() });
            return;
        }
        try {
            await engine.ensureConfigAndTodayState();
            const data = parsed.data;
            const current = await prisma.strategyConfigurations.findUnique({
                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            });
            if (!current) {
                res.status(404).json({ error: 'Strategy configuration not found' });
                return;
            }
            // Enforce strict pre-checks before enabling LIVE_AUTO
            if (data.tradingMode === 'LIVE_AUTO') {
                const session = zebuAccount.getActiveSession();
                if (!session) {
                    res.status(400).json({ error: 'Cannot enable LIVE AUTO MODE: Zebu account is not authenticated.' });
                    return;
                }
                if (!session.enabledExchanges.includes('BFO')) {
                    res.status(400).json({ error: 'Cannot enable LIVE AUTO MODE: BFO exchange segment is not enabled on account.' });
                    return;
                }
                const parityConfirmed = data.parityPolicyConfirmed ?? current.parityPolicyConfirmed;
                if (!parityConfirmed) {
                    res.status(400).json({
                        error: 'Cannot enable LIVE AUTO MODE: You must explicitly confirm the Synthetic Parity Strike Policy first.',
                    });
                    return;
                }
                if (!data.liveAutoExplicitConfirm) {
                    res.status(400).json({
                        error: 'Explicit user confirmation dialog approval (liveAutoExplicitConfirm: true) is required to enable LIVE AUTO MODE.',
                    });
                    return;
                }
            }
            const updated = await prisma.strategyConfigurations.update({
                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                data: {
                    ...(data.tradingMode !== undefined ? { tradingMode: data.tradingMode } : {}),
                    ...(data.parityStrikePolicy !== undefined ? { parityStrikePolicy: data.parityStrikePolicy } : {}),
                    ...(data.parityPolicyConfirmed !== undefined
                        ? {
                            parityPolicyConfirmed: data.parityPolicyConfirmed,
                            parityPolicyConfirmedAt: data.parityPolicyConfirmed ? new Date() : null,
                        }
                        : {}),
                    ...(data.lotSizeConfirmed !== undefined ? { lotSizeConfirmed: data.lotSizeConfirmed } : {}),
                    ...(data.confirmedLotSize !== undefined ? { confirmedLotSize: data.confirmedLotSize } : {}),
                    ...(data.numberOfLots !== undefined ? { numberOfLots: data.numberOfLots } : {}),
                    ...(data.maxQuantityLimit !== undefined ? { maxQuantityLimit: data.maxQuantityLimit } : {}),
                    ...(data.maxDailyLossLimit !== undefined ? { maxDailyLossLimit: data.maxDailyLossLimit } : {}),
                    ...(data.maxOrderValueLimit !== undefined ? { maxOrderValueLimit: data.maxOrderValueLimit } : {}),
                    ...(data.productType !== undefined ? { productType: data.productType } : {}),
                    ...(data.executionOrderPolicy !== undefined ? { executionOrderPolicy: data.executionOrderPolicy } : {}),
                    ...(data.marketableLimitBufferPct !== undefined ? { marketableLimitBufferPct: data.marketableLimitBufferPct } : {}),
                    ...(data.newEntriesEnabled !== undefined ? { newEntriesEnabled: data.newEntriesEnabled } : {}),
                    ...(data.tradingMode === 'LIVE_AUTO'
                        ? {
                            liveAutoConfirmedAt: new Date(),
                            liveAutoConfirmedAccountId: zebuAccount.getActiveSession()?.accountId ?? null,
                        }
                        : {}),
                },
            });
            if (data.parityStrikePolicy) {
                marketData.setParityPolicy(data.parityStrikePolicy);
            }
            await auditLogger.log('INFO', 'SYSTEM', `Strategy configuration updated (mode=${updated.tradingMode}, lots=${updated.numberOfLots})`);
            res.json(updated);
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update config' });
        }
    });
    router.post('/start', async (_req, res) => {
        try {
            // Enforce mandatory allocation mode selection, validation, confirmation & starting capital snapshot
            await capitalService.lockAndSnapshotForSession();
            await prisma.strategyConfigurations.update({
                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                data: { emergencyStopActive: false, newEntriesEnabled: true },
            });
            await engine.updateStatus('WAITING_FOR_SIGNAL');
            await auditLogger.log('SUCCESS', 'SYSTEM', 'Strategy entries enabled / started by user (allocation locked for session)');
            res.json(await engine.getSnapshot());
        }
        catch (err) {
            res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start strategy' });
        }
    });
    router.post('/stop', async (_req, res) => {
        try {
            await prisma.strategyConfigurations.update({
                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                data: { newEntriesEnabled: false },
            });
            await capitalService.unlockSession();
            await auditLogger.log('WARNING', 'SYSTEM', 'New strategy entries disabled by user (open positions remain protected; allocation unlocked for reconfiguration)');
            res.json(await engine.getSnapshot());
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to stop strategy' });
        }
    });
    router.post('/signals/:signalId/approve', async (req, res) => {
        try {
            const signalId = req.params.signalId;
            await prisma.tradingSignals.update({
                where: { id: signalId },
                data: { approvedByUser: true },
            });
            await engine.executeEntryForSignal(signalId);
            res.json(await engine.getSnapshot());
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to approve signal' });
        }
    });
    return router;
}
//# sourceMappingURL=strategy.routes.js.map