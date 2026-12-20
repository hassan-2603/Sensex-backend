import { Router } from 'express';
import { TradeCalendarService } from '../services/calendar/tradeCalendarService.js';
import { getIstDateString } from '../utils/time.js';

export function createCalendarRouter(calendarService: TradeCalendarService): Router {
  const router = Router();

  router.get('/month', async (req, res) => {
    try {
      const rawMonth = (req.query.month as string | undefined) ?? getIstDateString().slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(rawMonth)) {
        res.status(400).json({ error: 'Query parameter month must be formatted as YYYY-MM.' });
        return;
      }
      const [entries, overallSummary] = await Promise.all([
        calendarService.getMonthEntries(rawMonth),
        calendarService.getAllDatesSummary(),
      ]);
      res.json({ month: rawMonth, entries, overallSummary });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch calendar month' });
    }
  });

  router.get('/day/:date', async (req, res) => {
    try {
      const date = req.params.date;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        res.status(400).json({ error: 'Date parameter must be formatted as YYYY-MM-DD.' });
        return;
      }
      const detail = await calendarService.getDayDetail(date);
      if (!detail) {
        res.json({
          tradingDate: date,
          exists: false,
          detail: null,
        });
        return;
      }
      res.json({
        tradingDate: date,
        exists: true,
        detail,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch calendar day detail' });
    }
  });

  return router;
}
