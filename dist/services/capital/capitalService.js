import { prisma } from '../../db/prisma.js';
import { Decimal } from '../../utils/decimal.js';
import { getIstDateString } from '../../utils/time.js';
import { auditLogger } from '../audit/auditLogger.js';
import { calculateAllocatedCapital, evaluateCapitalAllocation, } from './capitalAllocationEngine.js';
export class CapitalService {
    zebuAccount;
    constructor(zebuAccount) {
        this.zebuAccount = zebuAccount;
    }
    async getOrCreateConfig() {
        return prisma.capitalConfiguration.upsert({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            create: {
                strategyId: 'SENSEX_MOMENTUM_V1',
                paperStartingCap: '500000.0000',
            },
            update: {},
        });
    }
    /**
     * Updates allocation configuration. Enforces session lock: once automation starts,
     * changes require stopping automation and explicitly confirming the new configuration.
     */
    async saveConfig(input) {
        const existing = await this.getOrCreateConfig();
        const strategyCfg = await prisma.strategyConfigurations.findUnique({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
        });
        if (existing.lockedForSession && strategyCfg?.newEntriesEnabled && !strategyCfg?.emergencyStopActive) {
            throw new Error('Allocation configuration is locked for the active trading session. Stop automation first, then explicitly confirm the new configuration.');
        }
        if (input.capitalPercentage <= 0 || input.capitalPercentage > 100) {
            throw new Error('Capital Used Per Trade (%) must be between 0.01 and 100.');
        }
        if (input.allocationMode === 'FIXED_LOTS') {
            if (!input.fixedLots || !Number.isInteger(input.fixedLots) || input.fixedLots <= 0) {
                throw new Error('Number of Lots must be a positive whole integer in FIXED LOTS mode.');
            }
        }
        const updated = await prisma.capitalConfiguration.update({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            data: {
                allocationMode: input.allocationMode,
                capitalPercentage: new Decimal(input.capitalPercentage).toFixed(4),
                fixedLots: input.allocationMode === 'FIXED_LOTS' ? input.fixedLots : null,
                ...(input.paperStartingCap && input.paperStartingCap > 0
                    ? { paperStartingCap: new Decimal(input.paperStartingCap).toFixed(4) }
                    : {}),
                isConfirmed: Boolean(input.isConfirmed),
                confirmedAt: input.isConfirmed ? new Date() : null,
                lockedForSession: false,
            },
        });
        await auditLogger.log('INFO', 'CAPITAL', `Capital configuration saved: mode=${updated.allocationMode}, pct=${updated.capitalPercentage}%, fixedLots=${updated.fixedLots ?? 'AUTO'}, confirmed=${updated.isConfirmed}`);
        return updated;
    }
    /**
     * Retrieves verified account funds from Zebu (live modes) or configured paper capital (PAPER mode).
     */
    async getVerifiedFundsSnapshot() {
        const strategyCfg = await prisma.strategyConfigurations.findUnique({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
        });
        const capCfg = await this.getOrCreateConfig();
        if (!strategyCfg || strategyCfg.tradingMode === 'PAPER') {
            const cap = new Decimal(capCfg.paperStartingCap.toString());
            return {
                verified: true,
                startingCapital: cap,
                availableFunds: cap,
                existingExposure: new Decimal(0),
                source: 'PAPER_SIMULATED',
            };
        }
        const session = this.zebuAccount.getActiveSession();
        if (!session) {
            return {
                verified: false,
                startingCapital: null,
                availableFunds: null,
                existingExposure: new Decimal(0),
                source: 'ZEBU_LIVE',
                reason: 'Zebu account is not authenticated; cannot verify live account funds.',
            };
        }
        const refreshed = await this.zebuAccount.refreshMargin();
        if (refreshed === null || refreshed.lt(0)) {
            return {
                verified: false,
                startingCapital: null,
                availableFunds: null,
                existingExposure: new Decimal(0),
                source: 'ZEBU_LIVE',
                reason: 'Unable to retrieve verified available margin from Zebu Limits API.',
            };
        }
        return {
            verified: true,
            startingCapital: refreshed,
            availableFunds: refreshed,
            existingExposure: new Decimal(0),
            source: 'ZEBU_LIVE',
        };
    }
    /**
     * Captures and persists the immutable DailyCapitalSnapshot for the trading day
     * when automation starts. Never silently mutates startingCapital intraday.
     */
    async lockAndSnapshotForSession(tradingDate = getIstDateString()) {
        const capCfg = await this.getOrCreateConfig();
        if (!capCfg.allocationMode) {
            throw new Error('Cannot start automation: Select either FIXED LOTS or FIXED PREMIUM mode first.');
        }
        if (!capCfg.capitalPercentage || new Decimal(capCfg.capitalPercentage.toString()).lte(0)) {
            throw new Error('Cannot start automation: Configure a valid Capital Used Per Trade (%).');
        }
        if (capCfg.allocationMode === 'FIXED_LOTS' && (!capCfg.fixedLots || capCfg.fixedLots <= 0)) {
            throw new Error('Cannot start automation: Configure a valid positive Number of Lots for FIXED LOTS mode.');
        }
        if (!capCfg.isConfirmed) {
            throw new Error('Cannot start automation: Explicitly confirm the final allocation configuration first.');
        }
        const funds = await this.getVerifiedFundsSnapshot();
        if (!funds.verified || !funds.startingCapital || !funds.availableFunds) {
            throw new Error(funds.reason ?? 'Cannot start automation: Account balance or available funds cannot be verified.');
        }
        if (funds.startingCapital.lte(0) || funds.availableFunds.lte(0)) {
            throw new Error('Cannot start automation: Live Zebu available balance is ₹0. Wait for Zebu morning BOD margin to load, click Refresh Margin, and try again.');
        }
        const tradingDay = await prisma.tradingDays.upsert({
            where: { tradingDate },
            create: { tradingDate },
            update: {},
        });
        const pct = new Decimal(capCfg.capitalPercentage.toString());
        const existingSnapshot = await prisma.dailyCapitalSnapshot.findUnique({ where: { tradingDate } });
        // Preserve immutable positive startingCapital if snapshot already exists for today; replace if previous snapshot was ₹0
        const existingStart = existingSnapshot ? new Decimal(existingSnapshot.startingCapital.toString()) : new Decimal(0);
        const startingCapital = existingStart.gt(0) ? existingStart : funds.startingCapital;
        const allocatedCapital = calculateAllocatedCapital(startingCapital, pct);
        const snapshot = await prisma.$transaction(async (tx) => {
            const snap = existingSnapshot
                ? await tx.dailyCapitalSnapshot.update({
                    where: { tradingDate },
                    data: {
                        startingCapital: startingCapital.toFixed(4),
                        availableFunds: funds.availableFunds.toFixed(4),
                        allocatedCapital: allocatedCapital.toFixed(4),
                        remainingCapital: allocatedCapital.minus(new Decimal(existingSnapshot.actualCapitalUsed.toString())).toFixed(4),
                        allocationMode: capCfg.allocationMode,
                        capitalPercentage: pct.toFixed(4),
                    },
                })
                : await tx.dailyCapitalSnapshot.create({
                    data: {
                        tradingDayId: tradingDay.id,
                        tradingDate,
                        startingCapital: startingCapital.toFixed(4),
                        availableFunds: funds.availableFunds.toFixed(4),
                        existingExposure: funds.existingExposure.toFixed(4),
                        allocatedCapital: allocatedCapital.toFixed(4),
                        reservedCapital: '0.0000',
                        actualCapitalUsed: '0.0000',
                        remainingCapital: allocatedCapital.toFixed(4),
                        allocationMode: capCfg.allocationMode,
                        capitalPercentage: pct.toFixed(4),
                    },
                });
            await tx.capitalConfiguration.update({
                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                data: {
                    lockedForSession: true,
                    lockedTradingDate: tradingDate,
                },
            });
            return snap;
        });
        await auditLogger.log('SUCCESS', 'CAPITAL', `Session capital locked (${capCfg.allocationMode}): Starting=₹${startingCapital.toFixed(2)}, Allocation=${pct.toFixed(2)}% (₹${allocatedCapital.toFixed(2)})`, { tradingDate, allocationMode: capCfg.allocationMode });
        return snapshot;
    }
    async unlockSession() {
        await prisma.capitalConfiguration.updateMany({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            data: { lockedForSession: false },
        });
    }
    /**
     * Computes live allocation preview or pre-order authoritative evaluation.
     */
    async evaluateForOrderOrPreview(params) {
        const today = params.tradingDate ?? getIstDateString();
        const capCfg = await this.getOrCreateConfig();
        const existingSnap = await prisma.dailyCapitalSnapshot.findUnique({ where: { tradingDate: today } });
        const liveFunds = await this.getVerifiedFundsSnapshot();
        const allocationMode = params.overrideConfig?.allocationMode !== undefined
            ? params.overrideConfig.allocationMode
            : capCfg.allocationMode;
        const capitalPercentage = params.overrideConfig?.capitalPercentage !== undefined
            ? params.overrideConfig.capitalPercentage
            : capCfg.capitalPercentage
                ? Number(capCfg.capitalPercentage.toString())
                : null;
        const fixedLots = params.overrideConfig?.fixedLots !== undefined ? params.overrideConfig.fixedLots : capCfg.fixedLots;
        // Starting capital is strictly from the immutable persisted session snapshot if one exists
        const startingCapital = existingSnap
            ? new Decimal(existingSnap.startingCapital.toString())
            : params.overrideConfig?.paperStartingCap && liveFunds.source === 'PAPER_SIMULATED'
                ? new Decimal(params.overrideConfig.paperStartingCap)
                : liveFunds.startingCapital;
        const availableFunds = params.overrideConfig?.paperStartingCap && liveFunds.source === 'PAPER_SIMULATED'
            ? new Decimal(params.overrideConfig.paperStartingCap)
            : liveFunds.availableFunds;
        const result = evaluateCapitalAllocation({
            allocationMode,
            startingCapital,
            availableFunds,
            capitalPercentage,
            fixedLots,
            optionPremium: params.optionPremium,
            lotSize: params.lotSize,
            tickSize: params.tickSize,
        });
        if (params.persistAudit && allocationMode) {
            await prisma.capitalAllocationAudit.create({
                data: {
                    tradingDate: today,
                    allocationMode,
                    startingCapital: result.startingCapital.toFixed(4),
                    availableFunds: result.availableFunds.toFixed(4),
                    capitalPercentage: result.capitalPercentage.toFixed(4),
                    allocationLimit: result.allocatedCapital.toFixed(4),
                    optionPremium: result.optionPremium ? result.optionPremium.toFixed(4) : null,
                    lotSize: result.lotSize,
                    requestedLots: result.requestedLots,
                    approvedLots: result.approvedLots,
                    estimatedCost: result.estimatedTotalCost.toFixed(4),
                    estimatedCharges: result.estimatedCharges.toFixed(4),
                    validationStatus: result.validationStatus,
                    rejectionReason: result.rejectionReason,
                },
            });
        }
        return result;
    }
    /**
     * Records actual capital committed upon entry fill inside PostgreSQL.
     */
    async recordActualCapitalCommitted(tradingDate, actualCost) {
        const snap = await prisma.dailyCapitalSnapshot.findUnique({ where: { tradingDate } });
        if (!snap)
            return;
        const allocated = new Decimal(snap.allocatedCapital.toString());
        const remaining = Decimal.max(0, allocated.minus(actualCost));
        await prisma.dailyCapitalSnapshot.update({
            where: { tradingDate },
            data: {
                actualCapitalUsed: actualCost.toFixed(4),
                remainingCapital: remaining.toFixed(4),
            },
        });
    }
}
//# sourceMappingURL=capitalService.js.map