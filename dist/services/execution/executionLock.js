import crypto from 'crypto';
import { prisma } from '../../db/prisma.js';
/**
 * Atomic single-authoritative execution lock backed by both an in-process mutex
 * and PostgreSQL StrategyState.executionLockOwner / executionLockExpiresAt.
 * Prevents duplicate order submission across concurrent ticks or multiple backend processes.
 */
export class ExecutionLock {
    ownerId = `worker-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    localLocked = false;
    async acquire(strategyId = 'SENSEX_MOMENTUM_V1', ttlMs = 15_000) {
        if (this.localLocked)
            return false;
        this.localLocked = true;
        const now = new Date();
        const expiresAt = new Date(now.getTime() + ttlMs);
        try {
            const result = await prisma.strategyState.updateMany({
                where: {
                    strategyId,
                    OR: [
                        { executionLockOwner: null },
                        { executionLockOwner: this.ownerId },
                        { executionLockExpiresAt: { lt: now } },
                    ],
                },
                data: {
                    executionLockOwner: this.ownerId,
                    executionLockExpiresAt: expiresAt,
                },
            });
            if (result.count === 0) {
                this.localLocked = false;
                return false;
            }
            return true;
        }
        catch {
            this.localLocked = false;
            return false;
        }
    }
    async release(strategyId = 'SENSEX_MOMENTUM_V1') {
        try {
            await prisma.strategyState.updateMany({
                where: { strategyId, executionLockOwner: this.ownerId },
                data: { executionLockOwner: null, executionLockExpiresAt: null },
            });
        }
        finally {
            this.localLocked = false;
        }
    }
    async withLock(fn, strategyId = 'SENSEX_MOMENTUM_V1', ttlMs = 15_000) {
        const acquired = await this.acquire(strategyId, ttlMs);
        if (!acquired) {
            throw new Error('Could not acquire atomic execution lock; another execution is already in progress.');
        }
        try {
            return await fn();
        }
        finally {
            await this.release(strategyId);
        }
    }
}
//# sourceMappingURL=executionLock.js.map