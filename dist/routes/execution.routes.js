import { Router } from 'express';
import { prisma } from '../db/prisma.js';
export function createExecutionRouter(engine, reconciliation) {
    const router = Router();
    router.get('/orders', async (req, res) => {
        try {
            const limit = Math.min(200, Number(req.query.limit ?? 100));
            const orders = await prisma.orders.findMany({
                orderBy: { submittedAt: 'desc' },
                take: limit,
                include: { fills: true },
            });
            res.json({ orders });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch orders' });
        }
    });
    router.get('/positions', async (_req, res) => {
        try {
            const positions = await prisma.positions.findMany({
                orderBy: { openedAt: 'desc' },
                take: 100,
            });
            res.json({ positions });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch positions' });
        }
    });
    router.get('/trades', async (_req, res) => {
        try {
            const trades = await prisma.positions.findMany({
                where: { isOpen: false },
                orderBy: { closedAt: 'desc' },
                take: 200,
            });
            res.json({ trades });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch trades' });
        }
    });
    router.get('/logs', async (req, res) => {
        try {
            const limit = Math.min(300, Number(req.query.limit ?? 100));
            const logs = await prisma.executionLogs.findMany({
                orderBy: { createdAt: 'desc' },
                take: limit,
            });
            res.json({ logs });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch execution logs' });
        }
    });
    router.post('/positions/close', async (req, res) => {
        try {
            const positionId = req.body?.positionId;
            if (positionId) {
                const closed = await engine.closePosition(positionId, 'MANUAL_CLOSE');
                res.json({ closed, snapshot: await engine.getSnapshot() });
                return;
            }
            const closed = await engine.closeAllOpenPositions('MANUAL_CLOSE');
            if (!closed) {
                const anyOpen = await prisma.positions.findFirst({ where: { isOpen: true } });
                if (!anyOpen) {
                    res.status(404).json({ error: 'No open strategy position found to close.' });
                    return;
                }
            }
            res.json({ closed, snapshot: await engine.getSnapshot() });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to close position' });
        }
    });
    router.post('/emergency-stop', async (_req, res) => {
        try {
            await engine.emergencyStop();
            res.json({ stopped: true, snapshot: await engine.getSnapshot() });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to trigger emergency stop' });
        }
    });
    router.post('/reconcile', async (_req, res) => {
        try {
            const summary = await reconciliation.reconcile();
            res.json(summary);
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Reconciliation failed' });
        }
    });
    return router;
}
//# sourceMappingURL=execution.routes.js.map