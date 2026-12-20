import http from 'http';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env.js';
import { prisma } from './db/prisma.js';
import { createRateLimiter, requireApiAuth } from './middleware/security.js';
import { createCalendarRouter } from './routes/calendar.routes.js';
import { createCapitalRouter } from './routes/capital.routes.js';
import { createExecutionRouter } from './routes/execution.routes.js';
import { createHealthRouter } from './routes/health.routes.js';
import { createMarketRouter } from './routes/market.routes.js';
import { createMultiStrikeRouter } from './routes/multiStrike.routes.js';
import { createPerformanceRouter } from './routes/performance.routes.js';
import { createStrategyRouter } from './routes/strategy.routes.js';
import { createBrokerRouter, createZebuRouter } from './routes/zebu.routes.js';
import { auditLogger } from './services/audit/auditLogger.js';
import { TradeCalendarService } from './services/calendar/tradeCalendarService.js';
import { CapitalService } from './services/capital/capitalService.js';
import { OrderExecutionEngine } from './services/execution/orderEngine.js';
import { ReconciliationService } from './services/execution/reconciliation.js';
import { InstrumentMasterService } from './services/market/instrumentMaster.js';
import { MarketDataService } from './services/market/marketDataService.js';
import { MultiStrikeService } from './services/multistrike/multiStrikeService.js';
import { SensexStrategyEngine } from './services/strategy/sensexEngine.js';
import { systemClock } from './utils/time.js';
import { ZebuRestClient } from './services/zebu/client.js';
import { ZebuAccountService } from './services/zebu/service.js';
import { ZebuMarketWebSocket } from './services/zebu/websocket.js';
import { logger } from './utils/logger.js';
import { BroadcastHub } from './ws/broadcastHub.js';
async function bootstrap() {
    const app = express();
    const server = http.createServer(app);
    const hub = new BroadcastHub();
    hub.attach(server);
    app.use(helmet());
    app.use(cors({
        origin: env.FRONTEND_ORIGIN,
        credentials: true,
    }));
    app.use(express.json({ limit: '2mb' }));
    // Instantiate core services
    const brokerClient = new ZebuRestClient();
    const zebuAccount = new ZebuAccountService(brokerClient);
    const zebuWs = new ZebuMarketWebSocket();
    const instrumentMaster = new InstrumentMasterService(brokerClient);
    const marketData = new MarketDataService(brokerClient, zebuAccount, zebuWs, instrumentMaster);
    const orderEngine = new OrderExecutionEngine(brokerClient, zebuAccount);
    const reconciliation = new ReconciliationService(brokerClient, zebuAccount);
    const capitalService = new CapitalService(zebuAccount);
    const calendarService = new TradeCalendarService();
    const multiStrikeService = new MultiStrikeService(zebuAccount, marketData);
    const strategyEngine = new SensexStrategyEngine(zebuAccount, marketData, orderEngine, reconciliation, capitalService, calendarService, systemClock, multiStrikeService);
    // Wire live broadcasts to frontend dashboards
    marketData.on('sensex_tick', (snap) => hub.broadcast({ type: 'SENSEX_TICK', data: snap }));
    marketData.on('candle_update', (bar) => hub.broadcast({
        type: 'CANDLE_UPDATE',
        data: {
            seriesType: bar.seriesType,
            time: Math.floor(bar.minuteStart.getTime() / 1000),
            open: Number(bar.open.toFixed(2)),
            high: Number(bar.high.toFixed(2)),
            low: Number(bar.low.toFixed(2)),
            close: Number(bar.close.toFixed(2)),
            isComplete: bar.isComplete,
        },
    }));
    marketData.on('candle_closed', (bar) => hub.broadcast({
        type: 'CANDLE_CLOSED',
        data: {
            seriesType: bar.seriesType,
            time: Math.floor(bar.minuteStart.getTime() / 1000),
            open: Number(bar.open.toFixed(2)),
            high: Number(bar.high.toFixed(2)),
            low: Number(bar.low.toFixed(2)),
            close: Number(bar.close.toFixed(2)),
            isComplete: true,
        },
    }));
    marketData.on('status_change', (status) => hub.broadcast({ type: 'MARKET_STATUS', data: status }));
    strategyEngine.on('state_update', (state) => hub.broadcast({ type: 'STRATEGY_STATE', data: state }));
    strategyEngine.on('zebu_status', (status) => hub.broadcast({ type: 'ZEBU_STATUS', data: status }));
    auditLogger.onLog((entry) => hub.broadcast({ type: 'EXECUTION_LOG', data: entry }));
    const authLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 15 });
    const apiLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 120 });
    // Public OAuth redirect callback from go.mynt.in (redirects back to frontend with captured ?zebu_code=...)
    app.get('/api/zebu/oauth/callback', (req, res) => {
        const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
        const baseFrontend = env.FRONTEND_ORIGIN.replace(/\/+$/, '');
        if (code) {
            res.redirect(`${baseFrontend}/?zebu_code=${encodeURIComponent(code)}`);
            return;
        }
        res.status(400).send('Missing ?code= parameter from Zebu MYNT OAuth redirect.');
    });
    // Mount API routes (health is public; sensitive routes protected by auth + rate limits)
    app.use('/api/health', createHealthRouter(zebuAccount, marketData));
    app.use('/api/broker', authLimiter, requireApiAuth, createBrokerRouter(zebuAccount, marketData, hub, () => strategyEngine.clearPendingAutoLogin()));
    app.use('/api/zebu', authLimiter, requireApiAuth, createZebuRouter(zebuAccount, marketData, hub, () => strategyEngine.clearPendingAutoLogin()));
    app.use('/api/market', apiLimiter, createMarketRouter(marketData));
    app.use('/api/strategy', apiLimiter, requireApiAuth, createStrategyRouter(strategyEngine, zebuAccount, marketData, capitalService));
    app.use('/api/capital', apiLimiter, requireApiAuth, createCapitalRouter(capitalService, marketData));
    app.use('/api/multi-strike', apiLimiter, requireApiAuth, createMultiStrikeRouter(multiStrikeService));
    app.use('/api/calendar', apiLimiter, createCalendarRouter(calendarService));
    app.use('/api', apiLimiter, requireApiAuth, createExecutionRouter(strategyEngine, reconciliation));
    app.use('/api/performance', apiLimiter, createPerformanceRouter());
    // Start backend autonomous strategy engine (resilient if DB not yet connected in dev)
    try {
        await strategyEngine.start();
    }
    catch (err) {
        logger.error({ err }, 'Strategy engine startup encountered an error (check DATABASE_URL)');
    }
    server.listen(env.PORT, () => {
        logger.info({ port: env.PORT, env: env.NODE_ENV }, 'SENSEX Momentum backend server listening');
    });
    const shutdown = async (signal) => {
        logger.info({ signal }, 'Graceful shutdown initiated');
        strategyEngine.stop();
        zebuWs.disconnect();
        hub.close();
        server.close();
        await prisma.$disconnect();
        process.exit(0);
    };
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
void bootstrap();
//# sourceMappingURL=index.js.map