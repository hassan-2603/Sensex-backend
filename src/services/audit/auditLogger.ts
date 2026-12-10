import { LogLevel, Prisma, RiskSeverity } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { logger } from '../../utils/logger.js';
import { getIstDateString } from '../../utils/time.js';

export interface AuditLogPayload {
  id?: string;
  tradingDate: string;
  level: LogLevel;
  category: string;
  message: string;
  details?: Record<string, unknown>;
  createdAt: string;
}

type LogListener = (entry: AuditLogPayload) => void;

export class AuditLogger {
  private listeners = new Set<LogListener>();

  onLog(listener: LogListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async log(
    level: LogLevel,
    category: string,
    message: string,
    details?: Record<string, unknown>,
    tradingDate: string = getIstDateString()
  ): Promise<void> {
    const logMethod = level === 'ERROR' || level === 'CRITICAL' ? 'error' : level === 'WARNING' ? 'warn' : 'info';
    logger[logMethod]({ category, tradingDate, details }, message);

    const payload: AuditLogPayload = {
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
          details: (details ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        },
      });
      payload.id = record.id;
      payload.createdAt = record.createdAt.toISOString();
    } catch (err) {
      logger.error({ err }, 'Failed to persist ExecutionLogs row');
    }

    for (const listener of this.listeners) {
      try {
        listener(payload);
      } catch {
        // ignore listener errors
      }
    }
  }

  async recordRiskEvent(
    eventType: string,
    severity: RiskSeverity,
    message: string,
    metadata?: Record<string, unknown>,
    tradingDate: string = getIstDateString()
  ): Promise<void> {
    await this.log(
      severity === 'CRITICAL' ? 'CRITICAL' : severity === 'WARNING' ? 'WARNING' : 'INFO',
      'RISK',
      `[${eventType}] ${message}`,
      metadata,
      tradingDate
    );

    try {
      await prisma.riskEvents.create({
        data: {
          tradingDate,
          eventType,
          severity,
          message,
          metadata: (metadata ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        },
      });
    } catch (err) {
      logger.error({ err }, 'Failed to persist RiskEvents row');
    }
  }
}

export const auditLogger = new AuditLogger();
