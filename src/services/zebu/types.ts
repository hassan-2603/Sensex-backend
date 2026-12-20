export type ZebuConnectionState = 'CONNECTED' | 'DISCONNECTED' | 'AUTHENTICATION_REQUIRED';
export type ZebuAuthFlowMode = 'LEGACY_NOREN' | 'OAUTH_BEARER';

export interface ZebuGenAcsTokParams {
  uid: string;
  oauthClientId: string; // e.g. Z56004_U
  apiSecret: string; // 64-char secret from go.mynt.in
  code: string; // auth code from OAuthlogin redirect
}

export interface ZebuGenAcsTokResponse {
  stat?: 'Ok' | 'Not_Ok';
  access_token?: string;
  susertoken?: string;
  actoken?: string;
  refresh_token?: string;
  actid?: string;
  uid?: string;
  uname?: string;
  brkname?: string;
  exarr?: string[];
  prarr?: Array<{ prd?: string; s_prdt_ali?: string; exch?: string[] }>;
  emsg?: string;
}

export interface ZebuQuickAuthParams {
  uid: string;
  pwd: string; // plain password; client hashes with sha256
  factor2: string; // 6-digit TOTP code
  vc: string;
  apiKey: string; // plain API key; client hashes sha256(uid + "|" + apiKey)
  imei?: string;
  apkversion?: string;
  source?: string;
}

export interface ZebuQuickAuthResponse {
  stat: 'Ok' | 'Not_Ok';
  susertoken?: string;
  actid?: string;
  uid?: string;
  uname?: string;
  brkname?: string;
  exarr?: string[];
  prarr?: Array<{ prd?: string; s_prdt_ali?: string; exch?: string[] }>;
  emsg?: string;
}

export interface ZebuUserDetailsResponse {
  stat: 'Ok' | 'Not_Ok';
  uid?: string;
  actid?: string;
  uname?: string;
  brkname?: string;
  exarr?: string[];
  prarr?: Array<{ prd?: string; s_prdt_ali?: string; exch?: string[] }>;
  emsg?: string;
}

export interface ZebuLimitsResponse {
  stat: 'Ok' | 'Not_Ok';
  cash?: string;
  payin?: string;
  payout?: string;
  brkcollamt?: string;
  unclearedcash?: string;
  marginused?: string;
  mtomcurper?: string;
  brokerage?: string;
  brkage_d_m?: string;
  premium?: string;
  premium_d_m?: string;
  peak_mar?: string;
  turnover?: string;
  emsg?: string;
}

export interface ZebuScripItem {
  exch: string;
  token: string;
  tsym: string;
  cname?: string;
  instname?: string;
  pp?: string;
  ls?: string; // lot size
  ti?: string; // tick size
  optt?: 'CE' | 'PE' | 'XX';
  strprc?: string;
  exd?: string; // expiry date e.g. 12-DEC-2026
}

export interface ZebuSearchScripResponse {
  stat: 'Ok' | 'Not_Ok';
  values?: ZebuScripItem[];
  emsg?: string;
}

export interface ZebuSecurityInfoResponse {
  stat: 'Ok' | 'Not_Ok';
  exch?: string;
  tsym?: string;
  token?: string;
  cname?: string;
  symname?: string;
  seg?: string;
  instname?: string;
  ls?: string; // lot size
  ti?: string; // tick size
  optt?: 'CE' | 'PE' | 'XX';
  strprc?: string;
  exd?: string;
  frzqty?: string;
  emsg?: string;
}

export interface ZebuOptionChainResponse {
  stat: 'Ok' | 'Not_Ok';
  values?: ZebuScripItem[];
  emsg?: string;
}

export interface ZebuQuoteResponse {
  stat: 'Ok' | 'Not_Ok';
  exch?: string;
  token?: string;
  tsym?: string;
  lp?: string;
  o?: string;
  h?: string;
  l?: string;
  c?: string;
  v?: string;
  ft?: string;
  ltt?: string;
  emsg?: string;
}

export interface ZebuTPSeriesBar {
  stat?: string;
  time: string; // e.g. "10-12-2026 09:15:00"
  ssboe: string; // epoch seconds
  into: string; // open
  inth: string; // high
  intl: string; // low
  intc: string; // close
  intv?: string; // volume
}

export interface ZebuPlaceOrderParams {
  uid: string;
  actid: string;
  exch: string;
  tsym: string;
  qty: string;
  prc: string;
  prd: string; // M, I, C
  trantype: 'B' | 'S';
  prctyp: 'LMT' | 'MKT' | 'SL-LMT' | 'SL-MKT';
  ret: 'DAY' | 'IOC' | 'EOS';
  trgprc?: string;
  dscqty?: string;
  remarks?: string; // used for idempotency / internal order correlation
  ordersource?: string;
}

export interface ZebuPlaceOrderResponse {
  stat: 'Ok' | 'Not_Ok';
  norenordno?: string;
  request_time?: string;
  emsg?: string;
}

export interface ZebuCancelOrderResponse {
  stat: 'Ok' | 'Not_Ok';
  result?: string;
  emsg?: string;
}

export interface ZebuModifyOrderParams {
  uid: string;
  exch: string;
  norenordno: string;
  tsym: string;
  qty: string;
  prctyp: 'LMT' | 'MKT' | 'SL-LMT' | 'SL-MKT';
  prc: string;
  trgprc?: string;
  prd?: string;
  ret?: 'DAY' | 'IOC' | 'EOS';
}

export interface ZebuModifyOrderResponse {
  stat: 'Ok' | 'Not_Ok';
  result?: string;
  request_time?: string;
  emsg?: string;
}

export interface ZebuOrderBookItem {
  stat?: string;
  norenordno: string;
  uid?: string;
  actid?: string;
  exch: string;
  tsym: string;
  token?: string;
  qty: string;
  fillshares?: string;
  avgprc?: string;
  prc?: string;
  trgprc?: string;
  trantype: 'B' | 'S';
  prctyp?: string;
  prd?: string;
  status: string; // COMPLETE | OPEN | PENDING | REJECTED | CANCELED | TRIGGER_PENDING
  rejreason?: string;
  remarks?: string;
  norentm?: string;
  exch_tm?: string;
}

export interface ZebuTradeBookItem {
  stat?: string;
  norenordno: string;
  flid?: string; // fill/trade id
  exch: string;
  tsym: string;
  token?: string;
  trantype: 'B' | 'S';
  flqty: string;
  flprc: string;
  fltm?: string;
  prd?: string;
}

export interface ZebuPositionBookItem {
  stat?: string;
  uid?: string;
  actid?: string;
  exch: string;
  tsym: string;
  token: string;
  prd: string;
  ls?: string;
  netqty: string;
  netavgprc?: string;
  daybuyqty?: string;
  daysellqty?: string;
  daybuyavgprc?: string;
  daysellavgprc?: string;
  daybuyamt?: string;
  daysellamt?: string;
  totbuyamt?: string;
  totsellamt?: string;
  totbuyavgprc?: string;
  totsellavgprc?: string;
  lp?: string;
  urmtom?: string;
  rpnl?: string;
}

export interface NormalizedTick {
  exchange: string;
  token: string;
  tradingSymbol?: string;
  ltp: string;
  open?: string;
  high?: string;
  low?: string;
  prevClose?: string;
  volume?: number;
  exchangeTimestamp: Date;
  receivedAt: Date;
}

export interface ZebuOrderUpdateMessage {
  t: 'om';
  norenordno: string;
  status: string;
  exch?: string;
  tsym?: string;
  qty?: string;
  fillsz?: string;
  fillshares?: string;
  avgprc?: string;
  rejreason?: string;
  remarks?: string;
}

export class ZebuApiError extends Error {
  constructor(
    message: string,
    public readonly code: 'AUTH_EXPIRED' | 'RATE_LIMITED' | 'TIMEOUT' | 'NETWORK' | 'BROKER_REJECTED' | 'INVALID_RESPONSE',
    public readonly raw?: unknown
  ) {
    super(message);
    this.name = 'ZebuApiError';
  }
}

export interface IBrokerClient {
  setAuthMode?(mode: ZebuAuthFlowMode): void;
  getAuthMode?(): ZebuAuthFlowMode;
  generateAccessToken?(params: ZebuGenAcsTokParams): Promise<ZebuGenAcsTokResponse>;
  quickAuth(params: ZebuQuickAuthParams): Promise<ZebuQuickAuthResponse>;
  getUserDetails(uid: string, jKey: string): Promise<ZebuUserDetailsResponse>;
  getLimits(uid: string, actid: string, jKey: string): Promise<ZebuLimitsResponse>;
  searchScrip(uid: string, exch: string, stext: string, jKey: string): Promise<ZebuSearchScripResponse>;
  getSecurityInfo(uid: string, exch: string, token: string, jKey: string): Promise<ZebuSecurityInfoResponse>;
  getOptionChain(uid: string, exch: string, tsym: string, strprc: string, cnt: number, jKey: string): Promise<ZebuOptionChainResponse>;
  getQuotes(uid: string, exch: string, token: string, jKey: string): Promise<ZebuQuoteResponse>;
  getTPSeries(uid: string, exch: string, token: string, stEpochSec: number, etEpochSec: number, intrv: string, jKey: string): Promise<ZebuTPSeriesBar[]>;
  placeOrder(params: ZebuPlaceOrderParams, jKey: string): Promise<ZebuPlaceOrderResponse>;
  modifyOrder?(params: ZebuModifyOrderParams, jKey: string): Promise<ZebuModifyOrderResponse>;
  cancelOrder(uid: string, norenordno: string, jKey: string): Promise<ZebuCancelOrderResponse>;
  getOrderBook(uid: string, jKey: string): Promise<ZebuOrderBookItem[]>;
  getSingleOrderHistory(uid: string, norenordno: string, jKey: string): Promise<ZebuOrderBookItem[]>;
  getTradeBook(uid: string, actid: string, jKey: string): Promise<ZebuTradeBookItem[]>;
  getPositionBook(uid: string, actid: string, jKey: string): Promise<ZebuPositionBookItem[]>;
}
