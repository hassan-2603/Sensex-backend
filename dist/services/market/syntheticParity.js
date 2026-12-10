import { env } from '../../config/env.js';
/**
 * Computes Synthetic SENSEX = Call Premium - Put Premium + Strike
 * Strictly enforces:
 * - Same strike and same expiry for CE and PE
 * - Positive valid option quotes
 * - Synchronized timestamps within maxSkewMs
 * - Neither quote stale relative to now
 * Never silently falls back to the actual index price.
 */
export function computeSyntheticSensex(params) {
    const { ceQuote, peQuote, policyUsed } = params;
    const now = params.now ?? new Date();
    const maxSkewMs = params.maxSkewMs ?? env.PARITY_SYNC_MAX_SKEW_MS;
    const maxStaleMs = params.maxStaleMs ?? env.STALE_FEED_THRESHOLD_MS;
    if (!ceQuote || !peQuote) {
        return {
            valid: false,
            reason: 'Missing CE or PE quote for synthetic parity calculation.',
            policyUsed,
        };
    }
    if (ceQuote.optionType !== 'CE' || peQuote.optionType !== 'PE') {
        return {
            valid: false,
            reason: 'Parity calculation requires one CE quote and one PE quote.',
            policyUsed,
        };
    }
    if (ceQuote.strike !== peQuote.strike) {
        return {
            valid: false,
            reason: `Strike mismatch: CE strike ${ceQuote.strike} != PE strike ${peQuote.strike}.`,
            policyUsed,
        };
    }
    if (ceQuote.expiry !== peQuote.expiry) {
        return {
            valid: false,
            reason: `Expiry mismatch: CE expiry ${ceQuote.expiry} != PE expiry ${peQuote.expiry}.`,
            policyUsed,
        };
    }
    if (ceQuote.ltp.lte(0) || peQuote.ltp.lte(0)) {
        return {
            valid: false,
            reason: `Non-positive option premium(s): CE=${ceQuote.ltp.toString()}, PE=${peQuote.ltp.toString()}.`,
            policyUsed,
        };
    }
    const ceAgeMs = Math.abs(now.getTime() - ceQuote.timestamp.getTime());
    const peAgeMs = Math.abs(now.getTime() - peQuote.timestamp.getTime());
    if (ceAgeMs > maxStaleMs || peAgeMs > maxStaleMs) {
        return {
            valid: false,
            reason: `Stale option quote(s): CE age=${ceAgeMs}ms, PE age=${peAgeMs}ms (limit=${maxStaleMs}ms).`,
            policyUsed,
        };
    }
    const skewMs = Math.abs(ceQuote.timestamp.getTime() - peQuote.timestamp.getTime());
    if (skewMs > maxSkewMs) {
        return {
            valid: false,
            reason: `Unsynchronized CE/PE quotes: skew=${skewMs}ms exceeds limit=${maxSkewMs}ms.`,
            policyUsed,
        };
    }
    // Exact formula: Synthetic SENSEX = CE - PE + Strike
    const syntheticSensex = ceQuote.ltp.minus(peQuote.ltp).plus(ceQuote.strike);
    return {
        valid: true,
        strike: ceQuote.strike,
        expiry: ceQuote.expiry,
        ceLtp: ceQuote.ltp,
        peLtp: peQuote.ltp,
        ceTimestamp: ceQuote.timestamp,
        peTimestamp: peQuote.timestamp,
        skewMs,
        syntheticSensex,
        policyUsed,
    };
}
//# sourceMappingURL=syntheticParity.js.map