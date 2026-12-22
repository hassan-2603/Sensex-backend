import { prisma } from '../../db/prisma.js';
import { Decimal } from '../../utils/decimal.js';
import { auditLogger } from '../audit/auditLogger.js';
import { selectNearestEligibleWeeklyExpiry } from '../market/instrumentMaster.js';
import { calculateMultiStrikeAllocation, isAllowedStrikeCount, selectMultiStrikeContracts, STRIKE_PATTERNS, } from './multiStrikeEngine.js';
export class MultiStrikeService {
    zebuAccount;
    marketData;
    constructor(zebuAccount, marketData) {
        this.zebuAccount = zebuAccount;
        this.marketData = marketData;
    }
    getPreviewAccount(accountSlot) {
        if ('getAccount' in this.zebuAccount) {
            if (accountSlot)
                return this.zebuAccount.getAccount(accountSlot);
            const firstConnected = this.zebuAccount.getConnectedEnabledAccounts()[0] ?? this.zebuAccount.getAllConnectedAccounts()[0];
            return firstConnected ?? this.zebuAccount.getAccount(1);
        }
        return this.zebuAccount;
    }
    async getOrCreateConfig() {
        return prisma.multiStrikeConfiguration.upsert({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            create: {
                strategyId: 'SENSEX_MOMENTUM_V1',
                enabled: false,
                strikeCount: 1,
                capitalPercentage: '30.0000',
                isConfirmed: false,
            },
            update: {},
        });
    }
    async saveConfig(input) {
        if (!isAllowedStrikeCount(input.strikeCount)) {
            throw new Error('Number of strikes must be one of: 1, 2, 3, 5, 7, 9, or 11.');
        }
        if (input.capitalPercentage <= 0 || input.capitalPercentage > 100) {
            throw new Error('Capital percentage must be strictly greater than 0 and at most 100.');
        }
        await this.getOrCreateConfig();
        const updated = await prisma.multiStrikeConfiguration.update({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            data: {
                enabled: input.enabled,
                strikeCount: input.strikeCount,
                capitalPercentage: new Decimal(input.capitalPercentage).toFixed(4),
                isConfirmed: input.isConfirmed ?? true,
                confirmedAt: new Date(),
            },
        });
        await auditLogger.log('INFO', 'CAPITAL', `Multi-Strike configuration saved: enabled=${updated.enabled}, strikes=${updated.strikeCount}, capitalPct=${updated.capitalPercentage}%`);
        return updated;
    }
    /**
     * Computes a fully dynamic live preview using current Zebu account balance
     * (zero hardcoded amounts) and live option chain contracts/premiums when available.
     */
    async computeLivePreview(params) {
        const saved = await this.getOrCreateConfig();
        const strikeCount = (params?.strikeCount ?? saved.strikeCount);
        const capitalPercentage = params?.capitalPercentage ?? Number(saved.capitalPercentage.toString());
        const direction = params?.direction ?? 'CE';
        if (!isAllowedStrikeCount(strikeCount)) {
            throw new Error('Number of strikes must be one of: 1, 2, 3, 5, 7, 9, or 11.');
        }
        const previewAcc = this.getPreviewAccount(params?.accountSlot);
        const session = previewAcc.getActiveSession();
        const liveBalance = session ? (await previewAcc.refreshMargin()) ?? session.availableMargin : null;
        const pattern = STRIKE_PATTERNS[strikeCount];
        const availableTradeCapital = liveBalance && liveBalance.gt(0) && capitalPercentage > 0 && capitalPercentage <= 100
            ? liveBalance.mul(capitalPercentage).div(100).toDecimalPlaces(4, Decimal.ROUND_DOWN)
            : null;
        const intendedCapitalPerOption = availableTradeCapital
            ? availableTradeCapital.div(strikeCount).toDecimalPlaces(4, Decimal.ROUND_DOWN)
            : null;
        const intendedSharePct = new Decimal(100).div(strikeCount).toDecimalPlaces(4);
        // Build structural pattern rows even before live option quotes arrive
        const patternRows = [
            {
                role: 'ATM',
                roleLabel: 'ATM',
                sharePct: intendedSharePct.toFixed(4),
                intendedCapital: intendedCapitalPerOption?.toFixed(2) ?? null,
                strike: null,
                tradingSymbol: null,
                livePremium: null,
                lotSize: null,
                executableLots: null,
                executableQuantity: null,
                actualExecutableCapital: null,
                unusedCapital: null,
            },
            ...Array.from({ length: pattern.otmCount }, (_, idx) => ({
                role: 'OTM',
                roleLabel: `OTM ${idx + 1}`,
                sharePct: intendedSharePct.toFixed(4),
                intendedCapital: intendedCapitalPerOption?.toFixed(2) ?? null,
                strike: null,
                tradingSymbol: null,
                livePremium: null,
                lotSize: null,
                executableLots: null,
                executableQuantity: null,
                actualExecutableCapital: null,
                unusedCapital: null,
            })),
            ...Array.from({ length: pattern.itmCount }, (_, idx) => ({
                role: 'ITM',
                roleLabel: `ITM ${idx + 1}`,
                sharePct: intendedSharePct.toFixed(4),
                intendedCapital: intendedCapitalPerOption?.toFixed(2) ?? null,
                strike: null,
                tradingSymbol: null,
                livePremium: null,
                lotSize: null,
                executableLots: null,
                executableQuantity: null,
                actualExecutableCapital: null,
                unusedCapital: null,
            })),
        ];
        // If live balance + option chain + spot are available, enrich with exact executable lots
        let liveAllocation = null;
        let previewWarning = null;
        if (!liveBalance || liveBalance.lte(0)) {
            previewWarning = 'Connect your Zebu MYNT account to load live balance and calculate exact trade capital.';
        }
        else {
            const contracts = this.marketData.instrumentMaster.getCachedContracts();
            const nearestExpiry = selectNearestEligibleWeeklyExpiry(contracts);
            const sensexSnap = this.marketData.getLiveSensexSnapshot();
            const spotStr = sensexSnap.syntheticSensex ?? sensexSnap.ltp;
            if (nearestExpiry && spotStr && Number(spotStr) > 0) {
                const selection = selectMultiStrikeContracts({
                    contracts,
                    direction,
                    underlyingSpot: spotStr,
                    expiryDate: nearestExpiry,
                    strikeCount,
                });
                if (selection.valid) {
                    const legInputs = selection.legs.map((leg) => {
                        const q = this.marketData.getOptionQuoteByToken(leg.contract.token);
                        return {
                            leg,
                            livePremium: q?.ltp ?? null,
                            quoteTimestamp: q?.timestamp ?? null,
                            freezeQuantity: leg.contract.freezeQty,
                        };
                    });
                    // Populate strikes/symbols into patternRows regardless of whether all quotes are warmed up
                    selection.legs.forEach((leg, i) => {
                        if (patternRows[i]) {
                            patternRows[i].strike = leg.contract.strike;
                            patternRows[i].tradingSymbol = leg.contract.tradingSymbol;
                            patternRows[i].lotSize = leg.contract.lotSize;
                            const q = this.marketData.getOptionQuoteByToken(leg.contract.token);
                            if (q)
                                patternRows[i].livePremium = q.ltp.toFixed(2);
                        }
                    });
                    const allHaveQuotes = legInputs.every((l) => l.livePremium !== null);
                    if (allHaveQuotes) {
                        liveAllocation = calculateMultiStrikeAllocation({
                            accountBalance: liveBalance,
                            capitalPercentage,
                            strikeCount,
                            legs: legInputs,
                            maxQuoteAgeMs: 60_000,
                        });
                        if (liveAllocation.allowed) {
                            liveAllocation.legs.forEach((al, i) => {
                                if (patternRows[i]) {
                                    patternRows[i].executableLots = al.executableLots;
                                    patternRows[i].executableQuantity = al.executableQuantity;
                                    patternRows[i].actualExecutableCapital = al.actualExecutableCapital.toFixed(2);
                                    patternRows[i].unusedCapital = al.unusedCapital.toFixed(2);
                                }
                            });
                        }
                        else {
                            previewWarning = liveAllocation.reason;
                        }
                    }
                }
                else {
                    previewWarning = selection.reason ?? null;
                }
            }
        }
        return {
            savedConfig: {
                enabled: saved.enabled,
                strikeCount: saved.strikeCount,
                capitalPercentage: new Decimal(saved.capitalPercentage.toString()).toFixed(2),
                isConfirmed: saved.isConfirmed,
                confirmedAt: saved.confirmedAt?.toISOString() ?? null,
            },
            preview: {
                accountSlot: previewAcc.accountSlot,
                zebuConnected: Boolean(session),
                accountBalance: liveBalance?.toFixed(2) ?? null,
                capitalPercentage: new Decimal(capitalPercentage).toFixed(2),
                availableTradeCapital: availableTradeCapital?.toFixed(2) ?? null,
                strikeCount,
                patternLabel: pattern.label,
                intendedCapitalPerOption: intendedCapitalPerOption?.toFixed(2) ?? null,
                intendedSharePct: intendedSharePct.toFixed(4),
                totalExecutableCapital: liveAllocation?.allowed ? liveAllocation.totalExecutableCapital.toFixed(2) : null,
                totalUnusedCapital: liveAllocation?.allowed ? liveAllocation.totalUnusedCapital.toFixed(2) : null,
                warning: previewWarning,
                rows: patternRows,
            },
        };
    }
    async recordExecutionAudit(params) {
        const a = params.allocation;
        const legsJson = params.legExecutionResults ??
            a.legs.map((l) => ({
                role: l.roleLabel,
                strike: l.strike,
                tradingSymbol: l.tradingSymbol,
                token: l.token,
                lotSize: l.lotSize,
                livePremium: l.livePremium.toFixed(4),
                intendedCapital: l.intendedCapital.toFixed(4),
                executableLots: l.executableLots,
                executableQuantity: l.executableQuantity,
                childOrderQuantities: l.childOrderQuantities,
                actualExecutableCapital: l.actualExecutableCapital.toFixed(4),
                unusedCapital: l.unusedCapital.toFixed(4),
            }));
        return prisma.multiStrikeExecutionAudit.upsert({
            where: { executionGroupId: params.executionGroupId },
            create: {
                accountSlot: params.accountSlot ?? 1,
                executionGroupId: params.executionGroupId,
                tradingDate: params.tradingDate,
                signalId: params.signalId ?? null,
                direction: params.direction,
                accountBalanceUsed: a.accountBalanceUsed.toFixed(4),
                capitalPercentage: a.capitalPercentage.toFixed(4),
                totalAllocatedCapital: a.availableTradeCapital.toFixed(4),
                strikeCount: a.strikeCount,
                intendedCapitalPerOption: a.intendedCapitalPerOption.toFixed(4),
                totalExecutableCapital: a.totalExecutableCapital.toFixed(4),
                totalActualDeployed: (params.totalActualDeployed ?? new Decimal(0)).toFixed(4),
                totalUnusedCapital: a.totalUnusedCapital.toFixed(4),
                status: params.status,
                failureReason: params.failureReason ?? a.reason ?? null,
                legsJson: legsJson,
            },
            update: {
                totalActualDeployed: (params.totalActualDeployed ?? new Decimal(0)).toFixed(4),
                status: params.status,
                failureReason: params.failureReason ?? a.reason ?? null,
                legsJson: legsJson,
            },
        });
    }
}
//# sourceMappingURL=multiStrikeService.js.map