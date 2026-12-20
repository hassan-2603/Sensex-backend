import { describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db/prisma.js';
import { ZebuRestClient } from '../src/services/zebu/client.js';
import { ZebuAccountService } from '../src/services/zebu/service.js';
import { IBrokerClient } from '../src/services/zebu/types.js';
import { SensexStrategyEngine } from '../src/services/strategy/sensexEngine.js';
import { isBase32TotpSecret, resolveTotp } from '../src/utils/crypto.js';
import { getNext0600IstUtc, istToUtcDate } from '../src/utils/time.js';

describe('Automatic Morning Zebu Login, TOTP & Margin Refresh Tests', () => {
  it('resolves 6-digit OTP verbatim and computes RFC 6238 TOTP from Base32 secret', () => {
    expect(resolveTotp('654321')).toBe('654321');
    expect(resolveTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000)).toBe('287082');
    expect(isBase32TotpSecret('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')).toBe(true);
    expect(isBase32TotpSecret('123456')).toBe(false);
  });

  it('computes next 06:00:00 AM IST expiry normalized to UTC', () => {
    const before0600 = istToUtcDate('2026-12-21', '05:45', 0);
    const sameDay0600 = istToUtcDate('2026-12-21', '06:00', 0);
    expect(getNext0600IstUtc(before0600).getTime()).toBe(sameDay0600.getTime());

    const at0845 = istToUtcDate('2026-12-21', '08:45', 0);
    const nextDay0600 = istToUtcDate('2026-12-22', '06:00', 0);
    expect(getNext0600IstUtc(at0845).getTime()).toBe(nextDay0600.getTime());
  });

  it('parses HTTP 400+ JSON emsg before throwing in ZebuRestClient', async () => {
    const client = new ZebuRestClient('https://go.mynt.in/NorenWClientTP', 2000);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        status: 400,
        ok: false,
        text: async () => JSON.stringify({ stat: 'Not_Ok', emsg: 'Invalid Input : Invalid OTP/TOTP' }),
      })
    );
    const res = await client.quickAuth({
      uid: 'DEMO_CLIENT_01',
      pwd: 'demo-password',
      factor2: '123456',
      vc: 'DEMO_CLIENT_01',
      apiKey: 'demo-base-key',
      imei: 'abc1234',
    });
    expect(res.stat).toBe('Not_Ok');
    expect(res.emsg).toBe('Invalid Input : Invalid OTP/TOTP');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        status: 401,
        ok: false,
        text: async () => JSON.stringify({ stat: 'Not_Ok', emsg: 'Session Expired : Invalid Session Key' }),
      })
    );
    await expect(client.getLimits('DEMO_CLIENT_01', 'DEMO_CLIENT_01', 'badtok')).rejects.toMatchObject({
      code: 'AUTH_EXPIRED',
      message: 'Session Expired : Invalid Session Key',
    });

    vi.unstubAllGlobals();
  });

  it('executes 08:45 IST auto-login, retries every 5 min on failure, stops on manual clear, and refreshes margin', async () => {
    let loginAttempts = 0;
    let shouldSucceed = false;
    let activeSession: Record<string, unknown> | null = null;
    const marginMock = vi.fn(async () => null);

    const mockZebu = {
      autoLoginFromSavedCredentials: vi.fn(async () => {
        loginAttempts += 1;
        if (!shouldSucceed) {
          throw new Error('Invalid Input : Temporary network failure');
        }
        activeSession = {
          sessionId: 's1',
          clientId: 'DEMO_CLIENT_01',
          accountId: 'DEMO_CLIENT_01',
          brokerName: 'ZEBU_MYNT',
          sessionToken: 'tok-123',
          authMode: 'LEGACY_NOREN',
          enabledExchanges: ['BFO', 'BSE'],
          availableProductTypes: ['M'],
          availableMargin: null,
          connectionStatus: 'CONNECTED',
          authenticatedAt: new Date(),
          lastVerifiedAt: new Date(),
        };
        return {
          connectionStatus: 'CONNECTED',
          hasStoredCredentials: true,
          clientIdMasked: '*****S30',
          accountId: '*****S30',
          brokerName: 'ZEBU_MYNT',
          enabledExchanges: ['BFO', 'BSE'],
          availableProductTypes: ['M'],
          availableMargin: '1000000.00',
          totpMode: 'SECRET',
          authenticatedAt: new Date().toISOString(),
          lastVerifiedAt: new Date().toISOString(),
          bfoEnabled: true,
          bseEnabled: true,
        };
      }),
      getActiveSession: vi.fn(() => activeSession),
      getPublicStatus: vi.fn(async () => ({
        connectionStatus: activeSession ? 'CONNECTED' : 'DISCONNECTED',
        availableMargin: '1000000.00',
      })),
      refreshMargin: marginMock,
    } as unknown as ZebuAccountService;

    const mockMarket = {
      on: vi.fn(),
      addActivePositionToken: vi.fn(),
      startLiveMarketData: vi.fn(async () => {}),
      zebuWs: { subscribe: vi.fn() },
    };
    const mockRecon = { setOnPositionSynced: vi.fn(), setOnPositionClosedByBrokerSl: vi.fn() };
    vi.spyOn(prisma.positions, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.tradingDays, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.strategyState, 'findUnique').mockResolvedValue(null);

    const engine = new SensexStrategyEngine(
      mockZebu,
      mockMarket as never,
      {} as never,
      mockRecon as never,
      {} as never,
      {} as never
    );

    const zebuEvents: unknown[] = [];
    engine.on('zebu_status', (s) => zebuEvents.push(s));

    // Weekend (Sunday 2026-12-20 08:45 IST) -> skipped
    await engine.runBrokerScheduleTick(istToUtcDate('2026-12-20', '08:45', 0));
    expect(loginAttempts).toBe(0);

    // Monday 2026-12-21 08:45:00 IST -> primary login fails, pending retry armed
    await engine.runBrokerScheduleTick(istToUtcDate('2026-12-21', '08:45', 0));
    expect(loginAttempts).toBe(1);
    expect(engine.getSchedulerState().autoLoginPendingForDate).toBe('2026-12-21');

    // Second tick in same 08:45 minute -> must NOT duplicate
    await engine.runBrokerScheduleTick(istToUtcDate('2026-12-21', '08:45', 15));
    expect(loginAttempts).toBe(1);

    // 08:50:00 IST retry succeeds -> clears pending retry, starts market data, emits zebu_status
    shouldSucceed = true;
    await engine.runBrokerScheduleTick(istToUtcDate('2026-12-21', '08:50', 0));
    expect(loginAttempts).toBe(2);
    expect(engine.getSchedulerState().autoLoginPendingForDate).toBeNull();
    expect(mockMarket.startLiveMarketData).toHaveBeenCalledTimes(1);
    expect(zebuEvents.length).toBe(1);

    // 08:55:12 IST -> auto margin refresh runs (second >= 10)
    await engine.runBrokerScheduleTick(istToUtcDate('2026-12-21', '08:55', 12));
    expect(marginMock).toHaveBeenCalledTimes(1);
    expect(zebuEvents.length).toBe(2);

    // Simulated manual disconnect clears pending retry -> 09:00 must NOT retry
    activeSession = null;
    engine.clearPendingAutoLogin();
    await engine.runBrokerScheduleTick(istToUtcDate('2026-12-21', '09:00', 0));
    expect(loginAttempts).toBe(2);

    vi.restoreAllMocks();
  });

  it('triggers QuickAuth using exact uppercase uid/vc, lowercase sha256 hashes, raw jData, and default abc1234 imei', async () => {
    const client = new ZebuRestClient('https://go.mynt.in/NorenWClientTP', 2000);
    let capturedBody = '';
    let capturedContentType = '';

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        capturedBody = String(init.body ?? '');
        capturedContentType = String((init.headers as Record<string, string>)['Content-Type'] ?? '');
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ stat: 'Ok', susertoken: 'tok123', actid: '47000S30' }),
        };
      })
    );

    const auth = await client.quickAuth({
      uid: 'demo_client_01',
      pwd: 'Password123',
      factor2: '123456',
      vc: 'demo_client_01',
      apiKey: 'ApiSecret',
    });

    expect(auth.stat).toBe('Ok');
    expect(capturedContentType).toBe('application/x-www-form-urlencoded');
    expect(capturedBody.startsWith('jData={"apkversion":')).toBe(true);
    const parsedPayload = JSON.parse(capturedBody.slice('jData='.length));
    expect(parsedPayload.uid).toBe('DEMO_CLIENT_01');
    expect(parsedPayload.vc).toBe('DEMO_CLIENT_01');
    expect(parsedPayload.imei).toBe('abc1234');
    expect(parsedPayload.source).toBe('API');
    expect(parsedPayload.pwd).toMatch(/^[a-f0-9]{64}$/);
    expect(parsedPayload.appkey).toMatch(/^[a-f0-9]{64}$/);

    vi.unstubAllGlobals();
  });
});
