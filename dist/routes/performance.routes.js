import { Router } from 'express';
import { prisma } from '../db/prisma.js';
import { getIstDateString } from '../utils/time.js';
import { runHistoricalBacktest } from '../services/strategy/backtester.js';
export function createPerformanceRouter() {
    const router = Router();
    router.get('/daily', async (req, res) => {
        try {
            const date = req.query.date ?? getIstDateString();
            const daily = await prisma.dailyPerformance.findUnique({ where: { tradingDate: date } });
            res.json({ tradingDate: date, daily });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch daily performance' });
        }
    });
    router.get('/history', async (_req, res) => {
        try {
            const history = await prisma.dailyPerformance.findMany({
                orderBy: { tradingDate: 'desc' },
                take: 180,
            });
            res.json({ history });
        }
        catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch performance history' });
        }
    });
    router.post('/backtest', (req, res) => {
        try {
            const rawDays = req.body?.days;
            if (!Array.isArray(rawDays) || rawDays.length === 0) {
                res.status(400).json({ error: 'Provide a non-empty days array with historical synthetic and option candles.' });
                return;
            }
            const days = rawDays.map((d) => ({
                tradingDate: String(d.tradingDate),
                dayOpenSynthetic: String(d.dayOpenSynthetic),
                lotSize: Number(d.lotSize ?? 20),
                lots: Number(d.lots ?? 1),
                slippagePoints: d.slippagePoints !== undefined ? String(d.slippagePoints) : '0.5',
                brokeragePerOrder: d.brokeragePerOrder !== undefined ? String(d.brokeragePerOrder) : '20',
                syntheticCandles: (d.syntheticCandles ?? []).map((c) => ({
                    minuteStart: new Date(String(c.minuteStart)),
                    open: String(c.open),
                    high: String(c.high),
                    low: String(c.low),
                    close: String(c.close),
                })),
                ceOptionCandles: (d.ceOptionCandles ?? []).map((c) => ({
                    minuteStart: new Date(String(c.minuteStart)),
                    open: String(c.open),
                    high: String(c.high),
                    low: String(c.low),
                    close: String(c.close),
                })),
                peOptionCandles: (d.peOptionCandles ?? []).map((c) => ({
                    minuteStart: new Date(String(c.minuteStart)),
                    open: String(c.open),
                    high: String(c.high),
                    low: String(c.low),
                    close: String(c.close),
                })),
            }));
            const report = runHistoricalBacktest(days);
            res.json(report);
        }
        catch (err) {
            res.status(400).json({ error: err instanceof Error ? err.message : 'Backtest failed' });
        }
    });
    return router;
}
//# sourceMappingURL=performance.routes.js.map