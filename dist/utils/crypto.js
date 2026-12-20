import crypto from 'crypto';
import { env } from '../config/env.js';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
function getKeyBuffer(hexKey = env.ENCRYPTION_KEY) {
    const buf = Buffer.from(hexKey, 'hex');
    if (buf.length !== 32) {
        throw new Error('Encryption key must be exactly 32 bytes (64 hex chars)');
    }
    return buf;
}
/**
 * Encrypts sensitive broker credentials or tokens at rest using AES-256-GCM.
 * Format: ivHex:authTagHex:cipherTextHex
 */
export function encryptSecret(plaintext, hexKey) {
    const key = getKeyBuffer(hexKey);
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}
/**
 * Decrypts AES-256-GCM encrypted payload.
 */
export function decryptSecret(payload, hexKey) {
    const parts = payload.split(':');
    if (parts.length !== 3) {
        throw new Error('Invalid encrypted payload format');
    }
    const [ivHex, authTagHex, encryptedHex] = parts;
    const key = getKeyBuffer(hexKey);
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const encrypted = Buffer.from(encryptedHex, 'hex');
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString('utf8');
}
/**
 * SHA-256 lowercase hex digest required by Zebu MYNT / Noren QuickAuth:
 * - pwd = sha256(password)
 * - appkey = sha256(uid + "|" + apiKey)
 */
export function sha256Hex(input) {
    return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}
/**
 * Masks sensitive strings for UI display without leaking credentials.
 */
export function maskSensitive(value, visibleEnd = 3) {
    if (!value)
        return '';
    if (value.length <= visibleEnd)
        return '*'.repeat(value.length);
    return `${'*'.repeat(Math.max(4, value.length - visibleEnd))}${value.slice(-visibleEnd)}`;
}
/**
 * RFC 4648 Base32 decoder for TOTP secrets.
 */
function base32Decode(input) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const cleaned = input.toUpperCase().replace(/[\s=-]+/g, '');
    if (!cleaned || !/^[A-Z2-7]+$/.test(cleaned)) {
        throw new Error('Invalid Base32 TOTP secret. Ensure you entered the TOTP secret key, not a 6-digit code.');
    }
    let bits = 0;
    let value = 0;
    const bytes = [];
    for (const char of cleaned) {
        const idx = alphabet.indexOf(char);
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return Buffer.from(bytes);
}
/**
 * RFC 6238 standards-compliant TOTP generator (HMAC-SHA1, 30s step, 6 digits).
 * Never confuses a 6-digit OTP code with a Base32 TOTP secret.
 */
export function generateTotpCode(base32Secret, timestampMs = Date.now()) {
    if (/^\d{6}$/.test(base32Secret.trim())) {
        throw new Error('Provided value looks like a 6-digit OTP code, not a Base32 TOTP secret.');
    }
    const key = base32Decode(base32Secret);
    const counter = Math.floor(timestampMs / 1000 / 30);
    const counterBuf = Buffer.alloc(8);
    counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
    counterBuf.writeUInt32BE(counter >>> 0, 4);
    const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binary = ((hmac[offset] & 0x7f) << 24) |
        ((hmac[offset + 1] & 0xff) << 16) |
        ((hmac[offset + 2] & 0xff) << 8) |
        (hmac[offset + 3] & 0xff);
    const otp = binary % 1_000_000;
    return otp.toString().padStart(6, '0');
}
export function isValidSixDigitOtp(code) {
    return /^\d{6}$/.test(code.trim());
}
/**
 * Checks whether a value is a Base32 TOTP secret (and not a 6-digit OTP).
 */
export function isBase32TotpSecret(value) {
    const trimmed = value.trim();
    if (!trimmed || isValidSixDigitOtp(trimmed))
        return false;
    const cleaned = trimmed.toUpperCase().replace(/[\s=-]+/g, '');
    if (!cleaned || !/^[A-Z2-7]+$/.test(cleaned))
        return false;
    return base32Decode(trimmed).length >= 10;
}
/**
 * Resolves either a direct 6-digit OTP code or a Base32 TOTP secret into a 6-digit RFC 6238 TOTP.
 */
export function resolveTotp(totpOrSecret, timestampMs = Date.now()) {
    const trimmed = totpOrSecret.trim();
    if (/^\d{6}$/.test(trimmed)) {
        return trimmed;
    }
    return generateTotpCode(trimmed, timestampMs);
}
//# sourceMappingURL=crypto.js.map