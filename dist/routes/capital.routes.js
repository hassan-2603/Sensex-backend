import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db/prisma.js';
import { Decimal } from '../utils/decimal.js';
import { getIstDateString } from '../utils/time.js';
const saveCapitalSchema = z.object({
    allocationMode: z.enum(['FIXED_LOTS', 'FIXED_PREMIUM']),
    capitalPercentage: z.number().gt(0).lte(100),
    fixedLots: z.number().int().positive().nullable().optional(),
    paperStartingCap: z.number().positive().optional(),
    isConfirmed: z.boolean().optional(),
});
const previewSchema = z.object({
    allocationMode: z.enum(['FIXED_LOTS', 'FIXED_PREMIUM']).nullable().optional(),
    capitalPercentage: z.number().nullable().optional(),
    fixedLots: z.number().int().nullable().optional(),
    paperStartingCap: z.number().positive().nullable().optional(),
    optionPremium: z.number().positive().nullable().optional(),
    lotSize: z.number().int().positive().nullable().optional(),
});
export function createCapitalRouter(capitalService, marketData) {
    const router = Router();
    router.get('/config', async (_req, res) => {
        try {
            const config = await capitalService.getOrCreateConfig();
            const funds = await capitalService.getVerifiedFundsSnapshot();
            const today = getIstDateString();
            const snapshot = await prisma.dailyCapitalSnapshot.findUnique({ where: { tradingDate: today } });
            res.json({
                config,
                funds: {
                    verified: funds.verified,
                    startingCapital: funds.startingCapital?.toFixed(2) ?? null,
                    availableFunds: funds.availableFunds?.toFixed(2) ?? null,
                    existingExposure: funds.existingExposure.toFixed(2),
                    source: funds.source,
                    reason: funds.reason ?? null,
                },
                todaySnapshot: snapshot,
            });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load capital configuration' });
        }
    });
    router.put('/config', async (req, res) => {
        const parsed = saveCapitalSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid capital configuration', details: parsed.error.flatten() });
            return;
        }
        try {
            const updated = await capitalService.saveConfig(parsed.data);
            res.json(updated);
        }
        catch (err) {
            res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save capital configuration' });
        }
    });
    router.post('/preview', async (req, res) => {
        const parsed = previewSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid preview parameters', details: parsed.error.flatten() });
            return;
        }
        try {
            const d = parsed.data;
            // Try live option contract metadata if caller didn't supply a preview option premium / lot size
            const contracts = marketData.instrumentMaster.getCachedContracts();
            const sampleContract = contracts[0] ?? null;
            const sampleQuote = sampleContract ? marketData.getOptionQuoteByToken(sampleContract.token) : null;
            const lotSize = d.lotSize ?? sampleContract?.lotSize ?? 20;
            const optionPremium = d.optionPremium ?? (sampleQuote ? Number(sampleQuote.ltp.toFixed(2)) : null);
            const evaluation = await capitalService.evaluateForOrderOrPreview({
                optionPremium,
                lotSize,
                tickSize: sampleContract?.tickSize ?? new Decimal('0.05'),
                overrideConfig: {
                    allocationMode: d.allocationMode,
                    capitalPercentage: d.capitalPercentage,
                    fixedLots: d.fixedLots,
                    paperStartingCap: d.paperStartingCap,
                },
                persistAudit: false,
            });
            res.json({
                allowed: evaluation.allowed,
                validationStatus: evaluation.validationStatus,
                rejectionReason: evaluation.rejectionReason,
                allocationMode: evaluation.allocationMode,
                startingCapital: evaluation.startingCapital.toFixed(2),
                availableFunds: evaluation.availableFunds.toFixed(2),
                capitalPercentage: evaluation.capitalPercentage.toFixed(2),
                allocatedCapital: evaluation.allocatedCapital.toFixed(2),
                effectiveSpendingCeiling: evaluation.effectiveSpendingCeiling.toFixed(2),
                optionPremium: evaluation.optionPremium?.toFixed(2) ?? null,
                lotSize: evaluation.lotSize,
                costPerLot: evaluation.costPerLot?.toFixed(2) ?? null,
                requestedLots: evaluation.requestedLots,
                approvedLots: evaluation.approvedLots,
                approvedQuantity: evaluation.approvedQuantity,
                estimatedOrderValue: evaluation.estimatedOrderValue.toFixed(2),
                estimatedCharges: evaluation.estimatedCharges.toFixed(2),
                estimatedTotalCost: evaluation.estimatedTotalCost.toFixed(2),
                remainingAllocatedCapital: evaluation.remainingAllocatedCapital.toFixed(2),
                remainingStartingCapital: evaluation.remainingStartingCapital.toFixed(2),
            });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to compute allocation preview' });
        }
    });
    router.get('/audits', async (_req, res) => {
        try {
            const audits = await prisma.capitalAllocationAudit.findMany({
                orderBy: { createdAt: 'desc' },
                take: 100,
            });
            res.json({ audits });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch allocation audits' });
        }
    });
    return router;
}
//# sourceMappingURL=capital.routes.js.map