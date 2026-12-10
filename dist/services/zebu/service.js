import { prisma } from '../../db/prisma.js';
import { decryptSecret, encryptSecret, generateTotpCode, isValidSixDigitOtp, maskSensitive, } from '../../utils/crypto.js';
import { Decimal } from '../../utils/decimal.js';
import { logger } from '../../utils/logger.js';
import { ZebuApiError } from './types.js';
export class ZebuAccountService {
    client;
    activeSessionCache = null;
    constructor(client) {
        this.client = client;
    }
    /**
     * Encrypts credentials, performs QuickAuth with standards-compliant TOTP,
     * verifies UserDetails and Limits, and persists the encrypted session token.
     */
    async connect(input) {
        const clientId = input.clientId.trim();
        const vendorCode = input.vendorCode.trim();
        const imei = (input.imei ?? 'sensex-platform-server-01').trim();
        // Determine 6-digit TOTP factor2 without ever substituting PAN/DOB
        let factor2;
        if (input.totpMode === 'SECRET') {
            if (!input.totpSecret?.trim()) {
                throw new Error('TOTP secret is required when TOTP mode is SECRET.');
            }
            factor2 = generateTotpCode(input.totpSecret.trim());
        }
        else {
            if (!input.totpCode || !isValidSixDigitOtp(input.totpCode)) {
                throw new Error('A valid 6-digit TOTP code is required.');
            }
            factor2 = input.totpCode.trim();
        }
        // Authenticate with Zebu MYNT QuickAuth
        const authRes = await this.client.quickAuth({
            uid: clientId,
            pwd: input.password,
            factor2,
            vc: vendorCode,
            apiKey: input.apiKey,
            imei,
        });
        if (authRes.stat !== 'Ok' || !authRes.susertoken) {
            throw new ZebuApiError(authRes.emsg ?? 'Zebu QuickAuth failed', 'BROKER_REJECTED', authRes);
        }
        const sessionToken = authRes.susertoken;
        // Verify account details after authentication
        const userDetails = await this.client.getUserDetails(clientId, sessionToken);
        if (userDetails.stat !== 'Ok') {
            throw new ZebuApiError(userDetails.emsg ?? 'Failed to verify Zebu user details', 'BROKER_REJECTED', userDetails);
        }
        const accountId = userDetails.actid ?? authRes.actid ?? clientId;
        const brokerName = userDetails.brkname ?? authRes.brkname ?? 'ZEBU_MYNT';
        const enabledExchanges = userDetails.exarr ?? authRes.exarr ?? [];
        const prarr = userDetails.prarr ?? authRes.prarr ?? [];
        const availableProductTypes = Array.from(new Set(prarr.map((p) => p.prd).filter((p) => Boolean(p))));
        // Fetch available margin if supported
        let availableMargin = null;
        try {
            const limits = await this.client.getLimits(clientId, accountId, sessionToken);
            if (limits.stat === 'Ok') {
                const cash = new Decimal(limits.cash ?? '0');
                const payin = new Decimal(limits.payin ?? '0');
                const collateral = new Decimal(limits.brkcollamt ?? '0');
                const used = new Decimal(limits.marginused ?? '0');
                availableMargin = cash.plus(payin).plus(collateral).minus(used);
            }
        }
        catch (err) {
            logger.warn({ err }, 'Could not fetch Zebu limits during connect; continuing with null margin');
        }
        // Store encrypted credentials at rest
        const credential = await prisma.brokerCredentials.upsert({
            where: { clientId },
            create: {
                brokerName,
                clientId,
                encryptedPassword: encryptSecret(input.password),
                encryptedApiKey: encryptSecret(input.apiKey),
                encryptedVendorCode: encryptSecret(vendorCode),
                encryptedTotpSecret: input.totpMode === 'SECRET' && input.totpSecret ? encryptSecret(input.totpSecret.trim()) : null,
                totpMode: input.totpMode,
                imei,
                isActive: true,
            },
            update: {
                brokerName,
                encryptedPassword: encryptSecret(input.password),
                encryptedApiKey: encryptSecret(input.apiKey),
                encryptedVendorCode: encryptSecret(vendorCode),
                encryptedTotpSecret: input.totpMode === 'SECRET' && input.totpSecret ? encryptSecret(input.totpSecret.trim()) : null,
                totpMode: input.totpMode,
                imei,
                isActive: true,
            },
        });
        // Deactivate older sessions
        await prisma.brokerSessions.updateMany({
            where: { clientId, isActive: true },
            data: { isActive: false, connectionStatus: 'DISCONNECTED' },
        });
        const now = new Date();
        const dbSession = await prisma.brokerSessions.create({
            data: {
                credentialId: credential.id,
                clientId,
                accountId,
                brokerName,
                encryptedSessionToken: encryptSecret(sessionToken),
                enabledExchanges,
                availableProductTypes,
                availableMargin: availableMargin ? availableMargin.toFixed(4) : null,
                connectionStatus: 'CONNECTED',
                authenticatedAt: now,
                lastVerifiedAt: now,
                isActive: true,
            },
        });
        this.activeSessionCache = {
            sessionId: dbSession.id,
            clientId,
            accountId,
            brokerName,
            sessionToken,
            enabledExchanges,
            availableProductTypes,
            availableMargin,
            connectionStatus: 'CONNECTED',
            authenticatedAt: now,
            lastVerifiedAt: now,
        };
        logger.info({ clientId: maskSensitive(clientId), accountId: maskSensitive(accountId), enabledExchanges }, 'Zebu session connected and verified');
        return this.getPublicStatus();
    }
    /**
     * Attempts to restore an active persisted session on startup or re-authenticate
     * automatically if a stored TOTP secret is available.
     */
    async restoreOrReauthenticate() {
        const existing = await prisma.brokerSessions.findFirst({
            where: { isActive: true },
            orderBy: { authenticatedAt: 'desc' },
            include: { credential: true },
        });
        if (existing) {
            try {
                const token = decryptSecret(existing.encryptedSessionToken);
                const details = await this.client.getUserDetails(existing.clientId, token);
                if (details.stat === 'Ok') {
                    await prisma.brokerSessions.update({
                        where: { id: existing.id },
                        data: { lastVerifiedAt: new Date(), connectionStatus: 'CONNECTED' },
                    });
                    this.activeSessionCache = {
                        sessionId: existing.id,
                        clientId: existing.clientId,
                        accountId: existing.accountId,
                        brokerName: existing.brokerName,
                        sessionToken: token,
                        enabledExchanges: existing.enabledExchanges,
                        availableProductTypes: existing.availableProductTypes,
                        availableMargin: existing.availableMargin ? new Decimal(existing.availableMargin.toString()) : null,
                        connectionStatus: 'CONNECTED',
                        authenticatedAt: existing.authenticatedAt,
                        lastVerifiedAt: new Date(),
                    };
                    return this.activeSessionCache;
                }
            }
            catch (err) {
                logger.warn({ err }, 'Persisted Zebu session failed verification; attempting reauthentication if TOTP secret stored');
                await this.markAuthenticationRequired(existing.id);
            }
        }
        // Try automatic reauthentication only if stored credentials have a TOTP secret
        const cred = await prisma.brokerCredentials.findFirst({
            where: { isActive: true, totpMode: 'SECRET', encryptedTotpSecret: { not: null } },
            orderBy: { updatedAt: 'desc' },
        });
        if (cred && cred.encryptedTotpSecret) {
            try {
                await this.connect({
                    clientId: cred.clientId,
                    password: decryptSecret(cred.encryptedPassword),
                    apiKey: decryptSecret(cred.encryptedApiKey),
                    vendorCode: decryptSecret(cred.encryptedVendorCode),
                    totpMode: 'SECRET',
                    totpSecret: decryptSecret(cred.encryptedTotpSecret),
                    imei: cred.imei,
                });
                return this.activeSessionCache;
            }
            catch (err) {
                logger.error({ err }, 'Automatic Zebu reauthentication failed');
            }
        }
        return null;
    }
    async markAuthenticationRequired(sessionId) {
        const id = sessionId ?? this.activeSessionCache?.sessionId;
        if (id) {
            await prisma.brokerSessions.updateMany({
                where: { id },
                data: { connectionStatus: 'AUTHENTICATION_REQUIRED', isActive: false },
            });
        }
        this.activeSessionCache = null;
    }
    async disconnect() {
        await prisma.brokerSessions.updateMany({
            where: { isActive: true },
            data: { isActive: false, connectionStatus: 'DISCONNECTED' },
        });
        this.activeSessionCache = null;
        return this.getPublicStatus();
    }
    getActiveSession() {
        if (!this.activeSessionCache || this.activeSessionCache.connectionStatus !== 'CONNECTED') {
            return null;
        }
        return this.activeSessionCache;
    }
    async refreshMargin() {
        const session = this.getActiveSession();
        if (!session)
            return null;
        try {
            const limits = await this.client.getLimits(session.clientId, session.accountId, session.sessionToken);
            if (limits.stat === 'Ok') {
                const available = new Decimal(limits.cash ?? '0')
                    .plus(limits.payin ?? '0')
                    .plus(limits.brkcollamt ?? '0')
                    .minus(limits.marginused ?? '0');
                session.availableMargin = available;
                session.lastVerifiedAt = new Date();
                await prisma.brokerSessions.update({
                    where: { id: session.sessionId },
                    data: {
                        availableMargin: available.toFixed(4),
                        lastVerifiedAt: session.lastVerifiedAt,
                    },
                });
                return available;
            }
        }
        catch (err) {
            if (err instanceof ZebuApiError && err.code === 'AUTH_EXPIRED') {
                await this.markAuthenticationRequired(session.sessionId);
            }
            logger.warn({ err }, 'Failed to refresh Zebu margin');
        }
        return session.availableMargin;
    }
    async getPublicStatus() {
        const cred = await prisma.brokerCredentials.findFirst({
            where: { isActive: true },
            orderBy: { updatedAt: 'desc' },
        });
        const session = this.activeSessionCache;
        if (session && session.connectionStatus === 'CONNECTED') {
            return {
                connectionStatus: 'CONNECTED',
                hasStoredCredentials: Boolean(cred),
                clientIdMasked: maskSensitive(session.clientId),
                accountId: maskSensitive(session.accountId),
                brokerName: session.brokerName,
                enabledExchanges: session.enabledExchanges,
                availableProductTypes: session.availableProductTypes,
                availableMargin: session.availableMargin ? session.availableMargin.toFixed(2) : null,
                totpMode: cred?.totpMode ?? null,
                authenticatedAt: session.authenticatedAt.toISOString(),
                lastVerifiedAt: session.lastVerifiedAt.toISOString(),
                bfoEnabled: session.enabledExchanges.includes('BFO'),
                bseEnabled: session.enabledExchanges.includes('BSE'),
            };
        }
        const latestDbSession = await prisma.brokerSessions.findFirst({
            orderBy: { updatedAt: 'desc' },
        });
        const status = latestDbSession?.connectionStatus === 'AUTHENTICATION_REQUIRED'
            ? 'AUTHENTICATION_REQUIRED'
            : 'DISCONNECTED';
        return {
            connectionStatus: status,
            hasStoredCredentials: Boolean(cred),
            clientIdMasked: cred ? maskSensitive(cred.clientId) : null,
            accountId: latestDbSession ? maskSensitive(latestDbSession.accountId) : null,
            brokerName: latestDbSession?.brokerName ?? cred?.brokerName ?? null,
            enabledExchanges: latestDbSession?.enabledExchanges ?? [],
            availableProductTypes: latestDbSession?.availableProductTypes ?? [],
            availableMargin: null,
            totpMode: cred?.totpMode ?? null,
            authenticatedAt: latestDbSession?.authenticatedAt.toISOString() ?? null,
            lastVerifiedAt: latestDbSession?.lastVerifiedAt.toISOString() ?? null,
            bfoEnabled: (latestDbSession?.enabledExchanges ?? []).includes('BFO'),
            bseEnabled: (latestDbSession?.enabledExchanges ?? []).includes('BSE'),
        };
    }
}
//# sourceMappingURL=service.js.map