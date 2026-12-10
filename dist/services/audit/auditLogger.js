import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { logger } from '../../utils/logger.js';
import { getIstDateString } from '../../utils/time.js';
export class AuditLogger {
    listeners = new Set();
    onLog(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    async log(level, category, message, details, tradingDate = getIstDateString()) {
        const logMethod = level === 'ERROR' || level === 'CRITICAL' ? 'error' : level === 'WARNING' ? 'warn' : 'info';
        logger[logMethod]({ category, tradingDate, details }, message);
        const payload = {
            tradingDate,
            level,
            category,
            message,
            details,
            createdAt: new Date().toISOString(),
        };
        try {
            const record = await prisma.executionLogs.create({
                data: {
                    tradingDate,
                    level,
                    category,
                    message,
                    details: (details ?? Prisma.JsonNull),
                },
            });
            payload.id = record.id;
            payload.createdAt = record.createdAt.toISOString();
        }
        catch (err) {
            logger.error({ err }, 'Failed to persist ExecutionLogs row');
        }
        for (const listener of this.listeners) {
            try {
                listener(payload);
            }
            catch {
                // ignore listener errors
            }
        }
    }
    async recordRiskEvent(eventType, severity, message, metadata, tradingDate = getIstDateString()) {
        await this.log(severity === 'CRITICAL' ? 'CRITICAL' : severity === 'WARNING' ? 'WARNING' : 'INFO', 'RISK', `[${eventType}] ${message}`, metadata, tradingDate);
        try {
            await prisma.riskEvents.create({
                data: {
                    tradingDate,
                    eventType,
                    severity,
                    message,
                    metadata: (metadata ?? Prisma.JsonNull),
                },
            });
        }
        catch (err) {
            logger.error({ err }, 'Failed to persist RiskEvents row');
        }
    }
}
export const auditLogger = new AuditLogger();
//# sourceMappingURL=auditLogger.js.map