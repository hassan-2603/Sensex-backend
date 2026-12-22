import { Router } from 'express';
import { prisma } from '../db/prisma.js';
import { MarketDataService } from '../services/market/marketDataService.js';
import { ZebuAccountManager } from '../services/zebu/accountManager.js';
import { formatIstIso } from '../utils/time.js';

export function createHealthRouter(
  accountManager: ZebuAccountManager,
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
    const zebuStatus = await accountManager.getAggregatedPublicStatus().catch(() => null);

    res.status(dbHealthy ? 200 : 503).json({
      status: dbHealthy ? 'ok' : 'degraded',
      database: dbHealthy ? 'connected' : 'disconnected',
      brokerConnection: zebuStatus?.connectionStatus ?? 'UNKNOWN',
      connectedAccounts: zebuStatus?.connectedCount ?? 0,
      enabledAccounts: zebuStatus?.enabledCount ?? 0,
      marketWsConnected: wsStatus.connected,
      marketFeedStale: wsStatus.stale,
      serverTimeIst: formatIstIso(),
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  return router;
}
