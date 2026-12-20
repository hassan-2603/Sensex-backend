import { describe, expect, it, vi } from 'vitest';
import { InstrumentMasterService } from '../src/services/market/instrumentMaster.js';
import { ZebuRestClient } from '../src/services/zebu/client.js';
import { IBrokerClient, ZebuApiError } from '../src/services/zebu/types.js';
import { ZebuMarketWebSocket } from '../src/services/zebu/websocket.js';
import { decryptSecret, encryptSecret, generateTotpCode, sha256Hex } from '../src/utils/crypto.js';

describe('Broker, Security & WebSocket Resilience Tests', () => {
  it('encrypts/decrypts credentials at rest with AES-256-GCM and hashes QuickAuth fields properly', () => {
    const secret = 'SuperSecretPassword!123';
    const encrypted = encryptSecret(secret);
    expect(encrypted).not.toContain(secret);
    expect(decryptSecret(encrypted)).toBe(secret);

    // SHA-256 verification
    expect(sha256Hex('test')).toBe('9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08');
  });

  it('generates RFC 6238 6-digit TOTP from Base32 secret and refuses a 6-digit code as secret', () => {
    // RFC 6238 test vector secret ("12345678901234567890" in Base32)
    const otp = generateTotpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000);
    expect(otp).toBe('287082');

    // Must never confuse a 6-digit OTP code with a TOTP secret
    expect(() => generateTotpCode('123456')).toThrow(/6-digit OTP code/);
  });

  it('detects invalid credentials and expired session responses from Zebu REST API', async () => {
    const client = new ZebuRestClient('https://go.mynt.in/NorenWClientTP', 2000);

    // Invalid credentials
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        status: 200,
        text: async () => JSON.stringify({ stat: 'Not_Ok', emsg: 'Invalid Input : Wrong Password' }),
      })
    );
    const badAuth = await client.quickAuth({
      uid: 'Z123',
      pwd: 'wrong',
      factor2: '123456',
      vc: 'Z123_U',
      apiKey: 'key123',
    });
    expect(badAuth.stat).toBe('Not_Ok');

    // Expired session detection
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        status: 200,
        text: async () => JSON.stringify({ stat: 'Not_Ok', emsg: 'Session Expired : Invalid Session Key' }),
      })
    );
    await expect(client.getOrderBook('Z123', 'expired-token')).rejects.toMatchObject({
      code: 'AUTH_EXPIRED',
    });

    // Rate limit 429 detection
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        status: 429,
        text: async () => 'Too Many Requests',
      })
    );
    await expect(client.getLimits('Z123', 'Z123', 'tok')).rejects.toBeInstanceOf(ZebuApiError);

    vi.unstubAllGlobals();
  });

  it('protects against duplicate ticks and out-of-order ticks in ZebuMarketWebSocket', () => {
    const ws = new ZebuMarketWebSocket('wss://go.mynt.in/NorenWSTP/');
    const received: Array<{ ltp: string; epoch: number }> = [];
    ws.on('tick', (t) => received.push({ ltp: t.ltp, epoch: t.exchangeTimestamp.getTime() }));

    // Initial tick at t=1765340000
    ws.processTouchlineFrame({ e: 'BSE', tk: '1', lp: '84000.00', ft: '1765340000' });
    // Duplicate tick (same ft, same ltp) -> ignored
    ws.processTouchlineFrame({ e: 'BSE', tk: '1', lp: '84000.00', ft: '1765340000' });
    // Out-of-order older tick -> ignored
    ws.processTouchlineFrame({ e: 'BSE', tk: '1', lp: '83950.00', ft: '1765339990' });
    // Newer tick -> accepted
    ws.processTouchlineFrame({ e: 'BSE', tk: '1', lp: '84010.00', ft: '1765340001' });

    expect(received.length).toBe(2);
    expect(received[0].ltp).toBe('84000.00');
    expect(received[1].ltp).toBe('84010.00');
  });

  it('verifies BSE|1 SENSEX index directly via GetQuotes when SearchScrip returns Exchange Not enabled', async () => {
    const mockClient = {
      searchScrip: vi.fn(async () => ({ stat: 'Not_Ok' as const, emsg: 'No Data : Exchange Not enabled' })),
      getQuotes: vi.fn(async (_uid: string, exch: string, token: string) => ({
        stat: 'Ok' as const,
        exch,
        token,
        tsym: 'SENSEX',
        lp: '83742.86',
      })),
    } as unknown as IBrokerClient;

    const master = new InstrumentMasterService(mockClient);
    const idx = await master.discoverSensexIndex('DEMO_CLIENT_01', 'TOK');
    expect(idx.exchange).toBe('BSE');
    expect(idx.token).toBe('1');
    expect(idx.tradingSymbol).toBe('SENSEX');
  });

  it('does not reuse stale ft timestamp when delta tick frame omits ft', () => {
    const ws = new ZebuMarketWebSocket('wss://go.mynt.in/NorenWSAPI/');
    const received: number[] = [];
    ws.on('tick', (t) => received.push(t.exchangeTimestamp.getTime()));

    // Initial snapshot frame with explicit old ft
    ws.processTouchlineFrame({ e: 'BSE', tk: '1', lp: '83700.00', ft: '1765340000' });
    // Delta frame omitting ft should advance using live wall clock, not repeat stale 1765340000
    ws.processTouchlineFrame({ e: 'BSE', tk: '1', lp: '83705.00' });

    expect(received.length).toBe(2);
    expect(received[0]).toBe(1765340000 * 1000);
    expect(received[1]).toBeGreaterThan(received[0]);
  });
});
