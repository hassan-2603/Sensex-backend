import dotenv from 'dotenv';
import path from 'path';
import { z } from 'zod';
dotenv.config({ path: path.resolve(process.cwd(), '.env') });
dotenv.config({ path: path.resolve(process.cwd(), '..', '.env') });
const envSchema = z.object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().positive().default(4000),
    DATABASE_URL: z.string().min(1).default('postgresql://sensex_user:sensex_pass@localhost:5432/sensex_trading?schema=public'),
    FRONTEND_ORIGIN: z.string().default('http://localhost:5173'),
    ENCRYPTION_KEY: z
        .string()
        .regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_KEY must be a 64-character hex string (32 bytes)')
        .default('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'),
    INTERNAL_API_SECRET: z.string().min(8).default('dev-internal-secret-change-in-prod'),
    ENFORCE_API_AUTH: z.enum(['true', 'false']).default('false'),
    EXCHANGE_HOLIDAYS: z.string().default(''),
    MANUAL_SL_OVERRIDE_DATE: z.string().default(''),
    ZEBU_REST_BASE_URL: z.string().url().default('https://go.mynt.in/NorenWClientTP'),
    ZEBU_WS_URL: z.string().default('wss://go.mynt.in/NorenWSTP/'),
    ZEBU_APK_VERSION: z.string().default('1.0.0'),
    ZEBU_IMEI: z.string().default('sensex-platform-server-01'),
    ZEBU_SOURCE: z.string().default('API'),
    ZEBU_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
    STALE_FEED_THRESHOLD_MS: z.coerce.number().int().positive().default(15000),
    PARITY_SYNC_MAX_SKEW_MS: z.coerce.number().int().positive().default(5000),
    WS_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(25000),
    RECONCILIATION_INTERVAL_MS: z.coerce.number().int().positive().default(30000),
});
export const env = envSchema.parse(process.env);
export const DEFAULT_DEV_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
export const DEFAULT_DEV_API_SECRET = 'dev-internal-secret-change-in-prod';
if (env.NODE_ENV === 'production') {
    if (env.ENCRYPTION_KEY === DEFAULT_DEV_ENCRYPTION_KEY) {
        throw new Error('CRITICAL SECURITY ERROR: Default ENCRYPTION_KEY cannot be used in production.');
    }
    if (env.INTERNAL_API_SECRET === DEFAULT_DEV_API_SECRET || env.INTERNAL_API_SECRET.length < 32) {
        throw new Error('CRITICAL SECURITY ERROR: Set a strong INTERNAL_API_SECRET (>= 32 chars) in production.');
    }
}
//# sourceMappingURL=env.js.map