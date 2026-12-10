import { Router } from 'express';
import { prisma } from '../db/prisma.js';
import { formatIstIso } from '../utils/time.js';
import { MarketDataService } from '../services/market/marketDataService.js';
import { ZebuAccountService } from '../services/zebu/service.js';

export function createHealthRouter(
  zebuAccount: ZebuAccountService,
  marketData: MarketDataService
): Router {
  const router = Router();

  router.get('/', async (_req, res) => {
    let dbHealthy = false;
    try {
      await prisma.$queryRaw`SELECT 1`;
      dbHealthy = true;
    } catch {
      dbHealthy = false;
    }

    const wsStatus = marketData.getMarketStatus();
    const zebuStatus = await zebuAccount.getPublicStatus().catch(() => null);

    res.status(dbHealthy ? 200 : 503).json({
      status: dbHealthy ? 'ok' : 'degraded',
      database: dbHealthy ? 'connected' : 'disconnected',
      brokerConnection: zebuStatus?.connectionStatus ?? 'UNKNOWN',
      marketWsConnected: wsStatus.connected,
      marketFeedStale: wsStatus.stale,
      serverTimeIst: formatIstIso(),
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  return router;
}
