import { Router } from 'express';
export function createMarketRouter(marketData) {
    const router = Router();
    router.get('/sensex', (_req, res) => {
        res.json(marketData.getLiveSensexSnapshot());
    });
    router.get('/candles', (req, res) => {
        const series = (req.query.series === 'SYNTHETIC_SENSEX' ? 'SYNTHETIC_SENSEX' : 'ACTUAL_SENSEX');
        const candles = marketData.candleBuilder.getCandles(series).map((c) => ({
            time: Math.floor(c.minuteStart.getTime() / 1000),
            minuteStart: c.minuteStart.toISOString(),
            open: Number(c.open.toFixed(2)),
            high: Number(c.high.toFixed(2)),
            low: Number(c.low.toFixed(2)),
            close: Number(c.close.toFixed(2)),
            volume: c.volume,
            isComplete: c.isComplete,
            source: c.source,
        }));
        res.json({ series, candles });
    });
    router.get('/option-chain', (_req, res) => {
        const contracts = marketData.instrumentMaster.getCachedContracts().map((c) => {
            const quote = marketData.getOptionQuoteByToken(c.token);
            return {
                exchange: c.exchange,
                token: c.token,
                tradingSymbol: c.tradingSymbol,
                optionType: c.optionType,
                strike: c.strike,
                expiryDate: c.expiryDate,
                lotSize: c.lotSize,
                tickSize: c.tickSize.toString(),
                isEnabled: c.isEnabled,
                ltp: quote?.ltp.toFixed(2) ?? null,
                quoteTimestamp: quote?.timestamp.toISOString() ?? null,
            };
        });
        res.json({
            count: contracts.length,
            lastRefreshedAt: marketData.instrumentMaster.getLastRefreshedAt()?.toISOString() ?? null,
            contracts,
        });
    });
    router.get('/status', (_req, res) => {
        res.json(marketData.getMarketStatus());
    });
    return router;
}
//# sourceMappingURL=market.routes.js.map