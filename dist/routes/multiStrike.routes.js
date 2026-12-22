import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db/prisma.js';
import { ALLOWED_STRIKE_COUNTS } from '../services/multistrike/multiStrikeEngine.js';
const saveMultiStrikeSchema = z.object({
    enabled: z.boolean(),
    strikeCount: z
        .number()
        .int()
        .refine((v) => ALLOWED_STRIKE_COUNTS.includes(v), {
        message: 'strikeCount must be one of 1, 2, 3, 5, 7, 9, or 11',
    }),
    capitalPercentage: z.number().gt(0).lte(100),
    isConfirmed: z.boolean().optional(),
});
const previewMultiStrikeSchema = z.object({
    accountSlot: z.coerce.number().int().min(1).max(4).optional(),
    strikeCount: z
        .number()
        .int()
        .refine((v) => ALLOWED_STRIKE_COUNTS.includes(v), {
        message: 'strikeCount must be one of 1, 2, 3, 5, 7, 9, or 11',
    })
        .optional(),
    capitalPercentage: z.number().gt(0).lte(100).optional(),
    direction: z.enum(['CE', 'PE']).optional(),
});
export function createMultiStrikeRouter(multiStrikeService) {
    const router = Router();
    router.get('/config', async (req, res) => {
        try {
            const slot = req.query.slot ? Number(req.query.slot) : undefined;
            const data = await multiStrikeService.computeLivePreview({ accountSlot: slot });
            res.json(data);
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load multi-strike configuration' });
        }
    });
    router.put('/config', async (req, res) => {
        const parsed = saveMultiStrikeSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid multi-strike configuration', details: parsed.error.flatten() });
            return;
        }
        try {
            await multiStrikeService.saveConfig(parsed.data);
            const data = await multiStrikeService.computeLivePreview();
            res.json(data);
        }
        catch (err) {
            res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save multi-strike configuration' });
        }
    });
    router.post('/preview', async (req, res) => {
        const parsed = previewMultiStrikeSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid preview parameters', details: parsed.error.flatten() });
            return;
        }
        try {
            const data = await multiStrikeService.computeLivePreview(parsed.data);
            res.json(data);
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to calculate multi-strike preview' });
        }
    });
    router.get('/audits', async (_req, res) => {
        try {
            const audits = await prisma.multiStrikeExecutionAudit.findMany({
                orderBy: { calculatedAt: 'desc' },
                take: 100,
            });
            res.json({ audits });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch multi-strike audits' });
        }
    });
    return router;
}
//# sourceMappingURL=multiStrike.routes.js.map