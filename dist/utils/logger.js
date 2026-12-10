import pino from 'pino';
export const logger = pino({
    level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
    redact: {
        paths: [
            'pwd',
            'password',
            'appkey',
            'apiKey',
            'totpSecret',
            'factor2',
            'susertoken',
            'jKey',
            'sessionToken',
            'encryptedPassword',
            'encryptedApiKey',
            'encryptedTotpSecret',
            'encryptedSessionToken',
            '*.pwd',
            '*.password',
            '*.appkey',
            '*.apiKey',
            '*.totpSecret',
            '*.susertoken',
            '*.jKey',
            '*.sessionToken',
        ],
        censor: '[REDACTED]',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
});
//# sourceMappingURL=logger.js.map