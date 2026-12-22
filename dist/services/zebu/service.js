import { prisma } from '../../db/prisma.js';
import { decryptSecret, encryptSecret, isBase32TotpSecret, isValidSixDigitOtp, maskSensitive, resolveTotp, } from '../../utils/crypto.js';
import { Decimal } from '../../utils/decimal.js';
import { logger } from '../../utils/logger.js';
import { getNext0600IstUtc } from '../../utils/time.js';
import { ZebuApiError } from './types.js';
export const ACCOUNT_SLOTS = [1, 2, 3, 4];
export class ZebuAccountService {
    client;
    activeSessionCache = null;
    accountSlot;
    accountLabel;
    executionEnabled = true;
    constructor(client, accountSlot = 1, accountLabel) {
        this.client = client;
        this.accountSlot = accountSlot;
        this.accountLabel = accountLabel ?? `Account ${accountSlot}`;
    }
    getClient() {
        return this.client;
    }
    getAccountLabel() {
        return this.accountLabel;
    }
    isExecutionEnabled() {
        return this.executionEnabled;
    }
    async setExecutionEnabled(enabled) {
        this.executionEnabled = enabled;
        await prisma.brokerCredentials.updateMany({
            where: { accountSlot: this.accountSlot },
            data: { executionEnabled: enabled },
        });
        return this.getPublicStatus();
    }
    extractLimitBreakdown(limits) {
        if (limits.stat !== 'Ok')
            return null;
        const cash = new Decimal(limits.cash ?? '0');
        const payin = new Decimal(limits.payin ?? '0');
        const brkcollamt = new Decimal(limits.brkcollamt ?? '0');
        const marginused = new Decimal(limits.marginused ?? '0');
        const availableMargin = cash.plus(payin).plus(brkcollamt).minus(marginused);
        return { availableMargin, cash, payin, brkcollamt, marginused };
    }
    /**
     * Saves or partially updates AES-encrypted credentials for this account slot (1..4).
     * Never overwrites existing encrypted fields when omitted on a partial update, and
     * only stores encryptedTotpSecret when a Base32 secret (not a 6-digit OTP) is provided.
     */
    async saveCredentials(input) {
        const clientId = input.clientId.trim().toUpperCase();
        if (!clientId) {
            throw new Error('Client ID is required.');
        }
        const clientConflict = await prisma.brokerCredentials.findUnique({ where: { clientId } });
        if (clientConflict && clientConflict.accountSlot !== this.accountSlot) {
            throw new Error(`Client ID ${maskSensitive(clientId)} is already configured on Account ${clientConflict.accountSlot}.`);
        }
        const existing = await prisma.brokerCredentials.findUnique({ where: { accountSlot: this.accountSlot } });
        const rawTotp = input.totpSecret?.trim();
        if (rawTotp && !isBase32TotpSecret(rawTotp)) {
            throw new Error('TOTP secret must be a valid Base32 key, not a 6-digit one-time OTP.');
        }
        const imei = input.imei?.trim() || existing?.imei || 'abc1234';
        const nextLabel = input.accountLabel?.trim() || existing?.accountLabel || this.accountLabel;
        const nextEnabled = input.executionEnabled ?? existing?.executionEnabled ?? this.executionEnabled;
        this.accountLabel = nextLabel;
        this.executionEnabled = nextEnabled;
        if (!existing) {
            if (!input.password?.trim() || !input.apiKey?.trim() || !input.vendorCode?.trim()) {
                throw new Error('Initial credential setup requires password, apiKey/apiSecret, and vendorCode.');
            }
            const created = await prisma.brokerCredentials.create({
                data: {
                    accountSlot: this.accountSlot,
                    accountLabel: nextLabel,
                    executionEnabled: nextEnabled,
                    brokerName: 'ZEBU_MYNT',
                    clientId,
                    encryptedPassword: encryptSecret(input.password),
                    encryptedApiKey: encryptSecret(input.apiKey.trim()),
                    encryptedVendorCode: encryptSecret(input.vendorCode.trim().toUpperCase()),
                    encryptedTotpSecret: rawTotp ? encryptSecret(rawTotp) : null,
                    totpMode: rawTotp ? 'SECRET' : 'MANUAL_OTP',
                    imei,
                    isActive: true,
                },
            });
            logger.info({ accountSlot: this.accountSlot, clientId: maskSensitive(clientId) }, 'Saved new encrypted broker credentials');
            return {
                saved: true,
                accountSlot: this.accountSlot,
                accountLabel: created.accountLabel,
                executionEnabled: created.executionEnabled,
                clientIdMasked: maskSensitive(clientId),
                hasStoredCredentials: true,
                totpMode: created.totpMode,
                imei: created.imei,
            };
        }
        const encryptedPassword = input.password?.trim() ? encryptSecret(input.password) : existing.encryptedPassword;
        const encryptedApiKey = input.apiKey?.trim() ? encryptSecret(input.apiKey.trim()) : existing.encryptedApiKey;
        const encryptedVendorCode = input.vendorCode?.trim()
            ? encryptSecret(input.vendorCode.trim().toUpperCase())
            : existing.encryptedVendorCode;
        const encryptedTotpSecret = rawTotp ? encryptSecret(rawTotp) : existing.encryptedTotpSecret;
        const totpMode = rawTotp ? 'SECRET' : existing.totpMode;
        const updated = await prisma.brokerCredentials.update({
            where: { id: existing.id },
            data: {
                clientId,
                accountLabel: nextLabel,
                executionEnabled: nextEnabled,
                encryptedPassword,
                encryptedApiKey,
                encryptedVendorCode,
                encryptedTotpSecret,
                totpMode,
                imei,
                isActive: true,
            },
        });
        logger.info({ accountSlot: this.accountSlot, clientId: maskSensitive(clientId) }, 'Updated encrypted broker credentials (partial-safe)');
        return {
            saved: true,
            accountSlot: this.accountSlot,
            accountLabel: updated.accountLabel,
            executionEnabled: updated.executionEnabled,
            clientIdMasked: maskSensitive(clientId),
            hasStoredCredentials: true,
            totpMode: updated.totpMode,
            imei: updated.imei,
        };
    }
    /**
     * Returns true if encrypted credentials with a Base32 TOTP secret are configured for QuickAuth auto-login.
     */
    async hasAutoLoginCredentials() {
        const cred = await prisma.brokerCredentials.findFirst({
            where: { accountSlot: this.accountSlot, isActive: true, executionEnabled: true, totpMode: 'SECRET', encryptedTotpSecret: { not: null } },
            select: { id: true },
        });
        return Boolean(cred);
    }
    /**
     * Authenticates using encrypted PostgreSQL credentials and live RFC 6238 TOTP.
     */
    async autoLoginFromSavedCredentials(triggerReason = 'SCHEDULED') {
        const cred = await prisma.brokerCredentials.findFirst({
            where: { accountSlot: this.accountSlot, isActive: true, totpMode: 'SECRET', encryptedTotpSecret: { not: null } },
            orderBy: { updatedAt: 'desc' },
        });
        if (!cred || !cred.encryptedTotpSecret) {
            throw new Error(`No active saved broker credentials with a Base32 TOTP secret found in PostgreSQL for Account ${this.accountSlot}.`);
        }
        logger.info({ accountSlot: this.accountSlot, clientId: maskSensitive(cred.clientId), triggerReason }, 'Executing Zebu QuickAuth from encrypted credentials');
        return this.connect({
            accountSlot: this.accountSlot,
            clientId: cred.clientId,
            password: decryptSecret(cred.encryptedPassword),
            apiKey: decryptSecret(cred.encryptedApiKey),
            vendorCode: decryptSecret(cred.encryptedVendorCode),
            totpMode: 'SECRET',
            totpSecret: decryptSecret(cred.encryptedTotpSecret),
            imei: cred.imei || 'abc1234',
        });
    }
    /**
     * Encrypts credentials, performs QuickAuth with standards-compliant TOTP,
     * verifies UserDetails and Limits, and persists the encrypted session token.
     */
    async connect(input) {
        const clientId = input.clientId.trim().toUpperCase();
        const vendorCode = input.vendorCode.trim().toUpperCase();
        const imei = (input.imei ?? 'abc1234').trim() || 'abc1234';
        // Determine 6-digit TOTP factor2 without ever substituting PAN/DOB
        let factor2;
        if (input.totpMode === 'SECRET') {
            if (!input.totpSecret?.trim()) {
                throw new Error('TOTP secret is required when TOTP mode is SECRET.');
            }
            factor2 = resolveTotp(input.totpSecret.trim());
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
        // Fetch available margin and full limit breakdown if supported
        let marginData = null;
        try {
            const limits = await this.client.getLimits(clientId, accountId, sessionToken);
            marginData = this.extractLimitBreakdown(limits);
        }
        catch (err) {
            logger.warn({ err }, 'Could not fetch Zebu limits during connect; continuing with null margin');
        }
        // Ensure this clientId isn't claimed by a different slot
        const clientConflict = await prisma.brokerCredentials.findUnique({ where: { clientId } });
        if (clientConflict && clientConflict.accountSlot !== this.accountSlot) {
            throw new Error(`Client ID ${maskSensitive(clientId)} is already assigned to Account ${clientConflict.accountSlot}.`);
        }
        // Store encrypted credentials at rest (preserving existing encryptedTotpSecret when in MANUAL_OTP update)
        const existingCred = await prisma.brokerCredentials.findUnique({ where: { accountSlot: this.accountSlot } });
        const nextEncryptedTotp = input.totpMode === 'SECRET' && input.totpSecret
            ? encryptSecret(input.totpSecret.trim())
            : existingCred?.encryptedTotpSecret ?? null;
        this.client.setAuthMode?.('LEGACY_NOREN');
        const credential = await prisma.brokerCredentials.upsert({
            where: { accountSlot: this.accountSlot },
            create: {
                accountSlot: this.accountSlot,
                accountLabel: this.accountLabel,
                executionEnabled: this.executionEnabled,
                brokerName,
                clientId,
                encryptedPassword: encryptSecret(input.password),
                encryptedApiKey: encryptSecret(input.apiKey.trim()),
                encryptedVendorCode: encryptSecret(vendorCode),
                encryptedTotpSecret: nextEncryptedTotp,
                totpMode: nextEncryptedTotp ? 'SECRET' : input.totpMode,
                imei,
                isActive: true,
            },
            update: {
                clientId,
                brokerName,
                encryptedPassword: encryptSecret(input.password),
                encryptedApiKey: encryptSecret(input.apiKey.trim()),
                encryptedVendorCode: encryptSecret(vendorCode),
                encryptedTotpSecret: nextEncryptedTotp,
                totpMode: input.totpMode === 'SECRET' || nextEncryptedTotp ? (input.totpMode === 'SECRET' ? 'SECRET' : existingCred?.totpMode ?? input.totpMode) : input.totpMode,
                imei,
                isActive: true,
            },
        });
        this.accountLabel = credential.accountLabel;
        this.executionEnabled = credential.executionEnabled;
        // Deactivate older sessions ONLY for this slot
        await prisma.brokerSessions.updateMany({
            where: { accountSlot: this.accountSlot, isActive: true },
            data: { isActive: false, connectionStatus: 'DISCONNECTED' },
        });
        const now = new Date();
        const expiresAt = getNext0600IstUtc(now);
        const sessionBundle = JSON.stringify({ uid: clientId, actid: accountId, susertoken: sessionToken });
        const dbSession = await prisma.brokerSessions.create({
            data: {
                accountSlot: this.accountSlot,
                credentialId: credential.id,
                clientId,
                accountId,
                brokerName,
                encryptedSessionToken: encryptSecret(sessionToken),
                encryptedSessionBundle: encryptSecret(sessionBundle),
                enabledExchanges,
                availableProductTypes,
                availableMargin: marginData ? marginData.availableMargin.toFixed(4) : null,
                cash: marginData ? marginData.cash.toFixed(4) : null,
                payin: marginData ? marginData.payin.toFixed(4) : null,
                brkcollamt: marginData ? marginData.brkcollamt.toFixed(4) : null,
                marginused: marginData ? marginData.marginused.toFixed(4) : null,
                connectionStatus: 'CONNECTED',
                authenticatedAt: now,
                lastVerifiedAt: now,
                expiresAt,
                isActive: true,
            },
        });
        this.activeSessionCache = {
            sessionId: dbSession.id,
            accountSlot: this.accountSlot,
            clientId,
            accountId,
            brokerName,
            sessionToken,
            authMode: 'LEGACY_NOREN',
            enabledExchanges,
            availableProductTypes,
            availableMargin: marginData?.availableMargin ?? null,
            cash: marginData?.cash ?? null,
            payin: marginData?.payin ?? null,
            brkcollamt: marginData?.brkcollamt ?? null,
            marginused: marginData?.marginused ?? null,
            expiresAt,
            connectionStatus: 'CONNECTED',
            authenticatedAt: now,
            lastVerifiedAt: now,
        };
        logger.info({ clientId: maskSensitive(clientId), accountId: maskSensitive(accountId), expiresAt: expiresAt.toISOString(), enabledExchanges }, 'Zebu session connected and verified');
        return this.getPublicStatus();
    }
    /**
     * Authenticates using Zebu MYNT OAuth 2.0 (GenAcsTok + Bearer token on NorenWClientAPI).
     * Completely separated from legacy QuickAuth flow.
     */
    async connectOAuth(input) {
        if (!this.client.generateAccessToken) {
            throw new Error('Broker adapter does not support OAuth 2.0 GenAcsTok.');
        }
        const clientId = input.clientId.trim().toUpperCase();
        const oauthClientId = input.oauthClientId.trim();
        const apiSecret = input.apiSecret.trim();
        const authCode = input.authCode.trim();
        const tokenRes = await this.client.generateAccessToken({
            uid: clientId,
            oauthClientId,
            apiSecret,
            code: authCode,
        });
        const accessToken = tokenRes.access_token ?? tokenRes.susertoken ?? tokenRes.actoken;
        if (tokenRes.stat === 'Not_Ok' || !accessToken) {
            throw new ZebuApiError(tokenRes.emsg ?? 'Zebu OAuth GenAcsTok failed', 'BROKER_REJECTED', tokenRes);
        }
        this.client.setAuthMode?.('OAUTH_BEARER');
        const userDetails = await this.client.getUserDetails(clientId, accessToken);
        if (userDetails.stat !== 'Ok') {
            throw new ZebuApiError(userDetails.emsg ?? 'Failed to verify Zebu user details via OAuth', 'BROKER_REJECTED', userDetails);
        }
        const accountId = userDetails.actid ?? tokenRes.actid ?? clientId;
        const brokerName = userDetails.brkname ?? tokenRes.brkname ?? 'ZEBU_MYNT';
        const enabledExchanges = userDetails.exarr ?? tokenRes.exarr ?? [];
        const prarr = userDetails.prarr ?? tokenRes.prarr ?? [];
        const availableProductTypes = Array.from(new Set(prarr.map((p) => p.prd).filter((p) => Boolean(p))));
        let availableMargin = null;
        try {
            const limits = await this.client.getLimits(clientId, accountId, accessToken);
            if (limits.stat === 'Ok') {
                const cash = new Decimal(limits.cash ?? '0');
                const payin = new Decimal(limits.payin ?? '0');
                const collateral = new Decimal(limits.brkcollamt ?? '0');
                const used = new Decimal(limits.marginused ?? '0');
                availableMargin = cash.plus(payin).plus(collateral).minus(used);
            }
        }
        catch (err) {
            logger.warn({ err }, 'Could not fetch Zebu limits during OAuth connect; continuing with null margin');
        }
        const clientConflict = await prisma.brokerCredentials.findUnique({ where: { clientId } });
        if (clientConflict && clientConflict.accountSlot !== this.accountSlot) {
            throw new Error(`Client ID ${maskSensitive(clientId)} is already assigned to Account ${clientConflict.accountSlot}.`);
        }
        const existingOauthCred = await prisma.brokerCredentials.findUnique({ where: { accountSlot: this.accountSlot } });
        const credential = await prisma.brokerCredentials.upsert({
            where: { accountSlot: this.accountSlot },
            create: {
                accountSlot: this.accountSlot,
                accountLabel: this.accountLabel,
                executionEnabled: this.executionEnabled,
                brokerName,
                clientId,
                encryptedPassword: encryptSecret('OAUTH_MANAGED'),
                encryptedApiKey: encryptSecret(apiSecret),
                encryptedVendorCode: encryptSecret(oauthClientId),
                encryptedTotpSecret: null,
                totpMode: 'OAUTH',
                imei: 'sensex-platform-server-01',
                isActive: true,
            },
            update: {
                clientId,
                brokerName,
                encryptedApiKey: encryptSecret(apiSecret),
                encryptedVendorCode: encryptSecret(oauthClientId),
                totpMode: 'OAUTH',
                isActive: true,
            },
        });
        this.accountLabel = credential.accountLabel ?? existingOauthCred?.accountLabel ?? this.accountLabel;
        this.executionEnabled = credential.executionEnabled;
        await prisma.brokerSessions.updateMany({
            where: { accountSlot: this.accountSlot, isActive: true },
            data: { isActive: false, connectionStatus: 'DISCONNECTED' },
        });
        const now = new Date();
        const dbSession = await prisma.brokerSessions.create({
            data: {
                accountSlot: this.accountSlot,
                credentialId: credential.id,
                clientId,
                accountId,
                brokerName,
                encryptedSessionToken: encryptSecret(accessToken),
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
            accountSlot: this.accountSlot,
            clientId,
            accountId,
            brokerName,
            sessionToken: accessToken,
            authMode: 'OAUTH_BEARER',
            enabledExchanges,
            availableProductTypes,
            availableMargin,
            connectionStatus: 'CONNECTED',
            authenticatedAt: now,
            lastVerifiedAt: now,
        };
        logger.info({ accountSlot: this.accountSlot, clientId: maskSensitive(clientId), authMode: 'OAUTH_BEARER', enabledExchanges }, 'Zebu OAuth session connected and verified');
        return this.getPublicStatus();
    }
    /**
     * Attempts to restore an active unexpired persisted session (now < expiresAt)
     * on startup or re-authenticate automatically if a stored TOTP secret is available.
     */
    async restoreOrReauthenticate() {
        const existingCred = await prisma.brokerCredentials.findUnique({
            where: { accountSlot: this.accountSlot },
        });
        if (existingCred) {
            this.accountLabel = existingCred.accountLabel;
            this.executionEnabled = existingCred.executionEnabled;
        }
        const existing = await prisma.brokerSessions.findFirst({
            where: { accountSlot: this.accountSlot, isActive: true },
            orderBy: { authenticatedAt: 'desc' },
            include: { credential: true },
        });
        if (existing) {
            if (existing.expiresAt && existing.expiresAt.getTime() <= Date.now()) {
                logger.info({ expiresAt: existing.expiresAt.toISOString() }, 'Persisted Zebu session passed 06:00 IST expiry; marking authentication required');
                await this.markAuthenticationRequired(existing.id);
            }
            else {
                let token = null;
                let restoredMode = 'LEGACY_NOREN';
                try {
                    if (existing.encryptedSessionBundle) {
                        try {
                            const bundle = JSON.parse(decryptSecret(existing.encryptedSessionBundle));
                            if (bundle.susertoken)
                                token = bundle.susertoken;
                        }
                        catch {
                            token = null;
                        }
                    }
                    if (!token) {
                        token = decryptSecret(existing.encryptedSessionToken);
                    }
                    restoredMode = existing.credential?.totpMode === 'OAUTH' ? 'OAUTH_BEARER' : 'LEGACY_NOREN';
                    this.client.setAuthMode?.(restoredMode);
                    const details = await this.client.getUserDetails(existing.clientId, token);
                    if (details.stat === 'Ok') {
                        await prisma.brokerSessions.update({
                            where: { id: existing.id },
                            data: { lastVerifiedAt: new Date(), connectionStatus: 'CONNECTED' },
                        });
                        this.activeSessionCache = {
                            sessionId: existing.id,
                            accountSlot: this.accountSlot,
                            clientId: existing.clientId,
                            accountId: existing.accountId,
                            brokerName: existing.brokerName,
                            sessionToken: token,
                            authMode: restoredMode,
                            enabledExchanges: existing.enabledExchanges,
                            availableProductTypes: existing.availableProductTypes,
                            availableMargin: existing.availableMargin ? new Decimal(existing.availableMargin.toString()) : null,
                            cash: existing.cash ? new Decimal(existing.cash.toString()) : null,
                            payin: existing.payin ? new Decimal(existing.payin.toString()) : null,
                            brkcollamt: existing.brkcollamt ? new Decimal(existing.brkcollamt.toString()) : null,
                            marginused: existing.marginused ? new Decimal(existing.marginused.toString()) : null,
                            expiresAt: existing.expiresAt,
                            connectionStatus: 'CONNECTED',
                            authenticatedAt: existing.authenticatedAt,
                            lastVerifiedAt: new Date(),
                        };
                        await this.refreshMargin();
                        return this.activeSessionCache;
                    }
                    await this.markAuthenticationRequired(existing.id);
                }
                catch (err) {
                    if ((err instanceof ZebuApiError && err.code === 'AUTH_EXPIRED') || !token) {
                        logger.warn({ err }, 'Persisted Zebu session expired; marking authentication required');
                        await this.markAuthenticationRequired(existing.id);
                    }
                    else {
                        // Transient Zebu API timeout / 502 / network hiccup on startup -> preserve valid unexpired persisted session!
                        logger.warn({ err }, 'Transient error verifying Zebu session on startup; restoring cached session cleanly');
                        this.activeSessionCache = {
                            sessionId: existing.id,
                            accountSlot: this.accountSlot,
                            clientId: existing.clientId,
                            accountId: existing.accountId,
                            brokerName: existing.brokerName,
                            sessionToken: token,
                            authMode: restoredMode,
                            enabledExchanges: existing.enabledExchanges,
                            availableProductTypes: existing.availableProductTypes,
                            availableMargin: existing.availableMargin ? new Decimal(existing.availableMargin.toString()) : null,
                            cash: existing.cash ? new Decimal(existing.cash.toString()) : null,
                            payin: existing.payin ? new Decimal(existing.payin.toString()) : null,
                            brkcollamt: existing.brkcollamt ? new Decimal(existing.brkcollamt.toString()) : null,
                            marginused: existing.marginused ? new Decimal(existing.marginused.toString()) : null,
                            expiresAt: existing.expiresAt,
                            connectionStatus: 'CONNECTED',
                            authenticatedAt: existing.authenticatedAt,
                            lastVerifiedAt: existing.lastVerifiedAt,
                        };
                        return this.activeSessionCache;
                    }
                }
            }
        }
        // Try automatic reauthentication only if stored credentials for this slot have a TOTP secret
        try {
            const cred = await prisma.brokerCredentials.findFirst({
                where: { accountSlot: this.accountSlot, isActive: true, totpMode: 'SECRET', encryptedTotpSecret: { not: null } },
                orderBy: { updatedAt: 'desc' },
            });
            if (cred?.encryptedTotpSecret) {
                await this.autoLoginFromSavedCredentials('STARTUP_RECOVERY');
                return this.activeSessionCache;
            }
        }
        catch (err) {
            logger.error({ err }, 'Automatic Zebu reauthentication failed on startup');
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
            where: { accountSlot: this.accountSlot, isActive: true },
            data: { isActive: false, connectionStatus: 'DISCONNECTED' },
        });
        this.activeSessionCache = null;
        return this.getPublicStatus();
    }
    getActiveSession() {
        if (!this.activeSessionCache || this.activeSessionCache.connectionStatus !== 'CONNECTED') {
            return null;
        }
        if (this.activeSessionCache.expiresAt && this.activeSessionCache.expiresAt.getTime() <= Date.now()) {
            return null;
        }
        return this.activeSessionCache;
    }
    async refreshMargin() {
        const session = this.getActiveSession();
        if (!session)
            return null;
        try {
            this.client.setAuthMode?.(session.authMode);
            const limits = await this.client.getLimits(session.clientId, session.accountId, session.sessionToken);
            const marginData = this.extractLimitBreakdown(limits);
            if (marginData) {
                session.availableMargin = marginData.availableMargin;
                session.cash = marginData.cash;
                session.payin = marginData.payin;
                session.brkcollamt = marginData.brkcollamt;
                session.marginused = marginData.marginused;
                session.lastVerifiedAt = new Date();
                await prisma.brokerSessions.update({
                    where: { id: session.sessionId },
                    data: {
                        availableMargin: marginData.availableMargin.toFixed(4),
                        cash: marginData.cash.toFixed(4),
                        payin: marginData.payin.toFixed(4),
                        brkcollamt: marginData.brkcollamt.toFixed(4),
                        marginused: marginData.marginused.toFixed(4),
                        lastVerifiedAt: session.lastVerifiedAt,
                    },
                });
                return marginData.availableMargin;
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
            where: { accountSlot: this.accountSlot, isActive: true },
            orderBy: { updatedAt: 'desc' },
        });
        if (cred) {
            this.accountLabel = cred.accountLabel;
            this.executionEnabled = cred.executionEnabled;
        }
        const session = this.activeSessionCache;
        if (session && session.connectionStatus === 'CONNECTED') {
            return {
                accountSlot: this.accountSlot,
                accountLabel: this.accountLabel,
                executionEnabled: this.executionEnabled,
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
            where: { accountSlot: this.accountSlot },
            orderBy: { updatedAt: 'desc' },
        });
        const status = latestDbSession?.connectionStatus === 'AUTHENTICATION_REQUIRED'
            ? 'AUTHENTICATION_REQUIRED'
            : 'DISCONNECTED';
        return {
            accountSlot: this.accountSlot,
            accountLabel: this.accountLabel,
            executionEnabled: this.executionEnabled,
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