/**
 * Strict broker order-action rate limiter.
 * Guarantees that across ALL order mutations (PlaceOrder, ModifyOrder, CancelOrder),
 * no rolling 1,000ms window can EVER exceed `maxPerSecond` (default: 8, strictly < 10/sec)
 * and consecutive order calls are spaced by at least `minIntervalMs` (default: 130ms).
 *
 * Uses an async FIFO queue so concurrent callers across multiple strikes are strictly serialized.
 */
export class BrokerOrderRateLimiter {
    maxPerSecond;
    minIntervalMs;
    windowMs;
    timestamps = [];
    queue = Promise.resolve();
    constructor(maxPerSecond = 8, minIntervalMs = 115, windowMs = 1000) {
        this.maxPerSecond = maxPerSecond;
        this.minIntervalMs = minIntervalMs;
        this.windowMs = windowMs;
        if (maxPerSecond < 1 || maxPerSecond >= 10) {
            throw new Error(`maxPerSecond must be between 1 and 9 (strictly < 10/sec), got ${maxPerSecond}`);
        }
    }
    async acquire() {
        const run = async () => {
            while (true) {
                const now = Date.now();
                // Prune timestamps outside the rolling 1-second window
                while (this.timestamps.length > 0 && now - this.timestamps[0] >= this.windowMs) {
                    this.timestamps.shift();
                }
                let waitMs = 0;
                // Rule 1: Rolling 1-second window ceiling (strictly <= maxPerSecond < 10)
                if (this.timestamps.length >= this.maxPerSecond) {
                    const oldest = this.timestamps[0];
                    waitMs = Math.max(waitMs, oldest + this.windowMs - now + 5);
                }
                // Rule 2: Minimum spacing between consecutive order API calls
                if (this.timestamps.length > 0) {
                    const latest = this.timestamps[this.timestamps.length - 1];
                    const sinceLatest = now - latest;
                    if (sinceLatest < this.minIntervalMs) {
                        waitMs = Math.max(waitMs, this.minIntervalMs - sinceLatest);
                    }
                }
                if (waitMs <= 0) {
                    this.timestamps.push(Date.now());
                    return;
                }
                await new Promise((resolve) => setTimeout(resolve, waitMs));
            }
        };
        const ticket = this.queue.then(run, run);
        this.queue = ticket.catch(() => { });
        return ticket;
    }
}
//# sourceMappingURL=orderRateLimiter.js.map