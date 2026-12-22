import { TradingMode } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { Decimal } from '../../utils/decimal.js';
import { ZebuRestClient } from './client.js';
import {
  ACCOUNT_SLOTS,
  AccountSlot,
  PublicZebuStatus,
  VerifiedZebuSession,
  ZebuAccountService,
} from './service.js';
import { IBrokerClient } from './types.js';

export interface MultiAccountZebuStatus extends PublicZebuStatus {
  accounts: PublicZebuStatus[];
  connectedCount: number;
  enabledCount: number;
  totalAvailableMargin: string | null;
}

/**
 * Coordinates 4 independent Zebu MYNT accounts (Account 1..Account 4), each with its own
 * REST client, credentials, encrypted session, authMode, and independent execution state.
 */
export class ZebuAccountManager {
  private readonly accounts = new Map<AccountSlot, ZebuAccountService>();

  constructor(clientFactory: (slot: AccountSlot) => IBrokerClient = () => new ZebuRestClient()) {
    for (const slot of ACCOUNT_SLOTS) {
      this.accounts.set(slot, new ZebuAccountService(clientFactory(slot), slot, `Account ${slot}`));
    }
  }

  public normalizeSlot(slot?: number | null): AccountSlot {
    if (slot === 2 || slot === 3 || slot === 4) return slot;
    return 1;
  }

  public getAccount(slot?: number | null): ZebuAccountService {
    return this.accounts.get(this.normalizeSlot(slot))!;
  }

  public getClient(slot?: number | null): IBrokerClient {
    return this.getAccount(slot).getClient();
  }

  public getAllAccounts(): ZebuAccountService[] {
    return ACCOUNT_SLOTS.map((slot) => this.accounts.get(slot)!);
  }

  /**
   * Returns all enabled accounts that currently hold a verified connected Zebu session.
   */
  public getConnectedEnabledAccounts(): ZebuAccountService[] {
    return this.getAllAccounts().filter((acc) => acc.isExecutionEnabled() && acc.getActiveSession() !== null);
  }

  /**
   * Returns all accounts that currently hold a verified connected Zebu session (even if toggled disabled for new entries).
   */
  public getAllConnectedAccounts(): ZebuAccountService[] {
    return this.getAllAccounts().filter((acc) => acc.getActiveSession() !== null);
  }

  /**
   * Returns the accounts eligible to participate in order execution for the given trading mode:
   * - PAPER: all enabled accounts that have stored credentials or active sessions (always including Account 1 fallback).
   * - LIVE_AUTO / LIVE_MANUAL: all enabled accounts across slots 1..4 (each is validated/executed independently;
   *   if e.g. only Account 1 is configured while 2..4 have no credentials yet, unconfigured empty slots without
   *   stored credentials or session are ignored so single-account setups behave 100% identically, while any
   *   configured/enabled slot that is disconnected reports an independent per-account skip without blocking others).
   */
  public async getExecutableAccounts(tradingMode: TradingMode): Promise<ZebuAccountService[]> {
    const creds = await prisma.brokerCredentials.findMany({ where: { isActive: true } });
    const configuredSlots = new Set<number>(creds.map((c) => c.accountSlot));

    const eligible: ZebuAccountService[] = [];
    for (const acc of this.getAllAccounts()) {
      const hasSession = acc.getActiveSession() !== null;
      const isConfigured = configuredSlots.has(acc.accountSlot) || hasSession;
      if (tradingMode === 'PAPER') {
        if (acc.isExecutionEnabled() && (isConfigured || acc.accountSlot === 1)) {
          eligible.push(acc);
        }
      } else {
        if (acc.isExecutionEnabled() && (isConfigured || acc.accountSlot === 1)) {
          eligible.push(acc);
        }
      }
    }
    return eligible;
  }

  /**
   * Returns the best available active Zebu session + isolated REST client for market-data feeds & option chain.
   * Falls back seamlessly to Accounts 2, 3, or 4 if Account 1 is disconnected.
   */
  public getMarketDataSession(): { accountSlot: number; session: VerifiedZebuSession; client: IBrokerClient } | null {
    for (const slot of ACCOUNT_SLOTS) {
      const acc = this.accounts.get(slot)!;
      const sess = acc.getActiveSession();
      if (sess) {
        return { accountSlot: slot, session: sess, client: acc.getClient() };
      }
    }
    return null;
  }

  public getActiveSession(slot: number = 1): VerifiedZebuSession | null {
    return this.getAccount(slot).getActiveSession();
  }

  public hasAnyActiveSession(): boolean {
    return this.getAllAccounts().some((acc) => acc.getActiveSession() !== null);
  }

  public async restoreOrReauthenticateAll(): Promise<VerifiedZebuSession[]> {
    const results = await Promise.allSettled(this.getAllAccounts().map((acc) => acc.restoreOrReauthenticate()));
    const restored: VerifiedZebuSession[] = [];
    for (const res of results) {
      if (res.status === 'fulfilled' && res.value) {
        restored.push(res.value);
      }
    }
    return restored;
  }

  public async refreshAllMargins(): Promise<void> {
    await Promise.allSettled(
      this.getAllConnectedAccounts().map((acc) => acc.refreshMargin())
    );
  }

  public async getAggregatedPublicStatus(): Promise<MultiAccountZebuStatus> {
    const accounts = await Promise.all(this.getAllAccounts().map((acc) => acc.getPublicStatus()));
    const connected = accounts.filter((a) => a.connectionStatus === 'CONNECTED');
    const primary = connected[0] ?? accounts[0];

    let totalMargin = new Decimal(0);
    let hasAnyMargin = false;
    for (const acc of connected) {
      if (acc.availableMargin !== null) {
        hasAnyMargin = true;
        totalMargin = totalMargin.plus(new Decimal(acc.availableMargin));
      }
    }

    const totalStr = hasAnyMargin ? totalMargin.toFixed(2) : null;
    const enabledCount = accounts.filter(
      (a) => a.executionEnabled !== false && (a.hasStoredCredentials || a.connectionStatus === 'CONNECTED' || a.accountSlot === 1)
    ).length;

    return {
      ...primary,
      connectionStatus: connected.length > 0 ? 'CONNECTED' : primary.connectionStatus,
      availableMargin: totalStr,
      totalAvailableMargin: totalStr,
      connectedCount: connected.length,
      enabledCount,
      accounts,
    };
  }
}
