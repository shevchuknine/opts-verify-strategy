// Клиент Bybit API V5: подпись, повторы чтения, типизированные обёртки нужных методов.
// Правило: GET повторяются с нарастающей паузой; POST /v5/order/create отправляется ровно один раз.

import { createHmac } from 'node:crypto';
import { errText, log, setLogClockOffset } from './log.ts';
import type { BookLevel, OptType, Side } from './logic.ts';

const RECV_WINDOW = '10000';
const HTTP_TIMEOUT_MS = 10_000;
const READ_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
// 10000 — таймаут сервера, 10002 — рассинхрон времени, 10006 — лимит запросов, 10016 — внутренняя ошибка.
const RETRIABLE_RET_CODES = new Set([10000, 10002, 10006, 10016]);

export class BybitApiError extends Error {
  constructor(
    readonly retCode: number,
    readonly retMsg: string,
    readonly path: string,
  ) {
    super(`Bybit ${path}: retCode=${retCode} ${retMsg}`);
  }
}

export class TransportError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

type Params = Record<string, string | number | boolean | undefined>;

export interface Instrument {
  symbol: string;
  type: OptType;
  strike: number;
  /** Код экспирации из символа, например 16NOV26 */
  expCode: string;
  status: string;
  settleCoin: string;
  deliveryTime: number;
  deliveryFeeRate: string;
  tickSize: string;
  minOrderQty: string;
  maxOrderQty: string;
  qtyStep: string;
}

export interface Ticker {
  symbol: string;
  bid: number;
  bidSize: number;
  bidIv: number;
  ask: number;
  askSize: number;
  askIv: number;
  markPrice: number;
  markIv: number;
  indexPrice: number;
  underlyingPrice: number;
}

export interface Wallet {
  totalEquity: number;
  totalWalletBalance: number;
  totalAvailableBalance: number;
  totalInitialMargin: number;
  totalMaintenanceMargin: number;
  accountIMRate: number;
  accountMMRate: number;
  coins: { coin: string; equity: number; walletBalance: number }[];
}

export interface Position {
  symbol: string;
  side: string;
  size: number;
  avgPrice: number;
  positionIM: string;
  positionMM: string;
  markPrice: number;
  unrealisedPnl: number;
}

export interface OrderInfo {
  orderId: string;
  orderLinkId: string;
  symbol: string;
  side: string;
  orderStatus: string;
  price: number;
  qty: number;
  cumExecQty: number;
  avgPrice: number;
  cumExecFee: number;
  rejectReason: string;
  cancelType: string;
  createdTime: number;
  updatedTime: number;
}

export interface Execution {
  execId: string;
  orderId: string;
  symbol: string;
  side: string;
  execPrice: number;
  execQty: number;
  execFee: number;
  feeRate: string;
  feeCurrency: string;
  execTime: number;
  isMaker: boolean;
  execType: string;
  underlyingPrice: string;
  tradeIv: string;
}

export interface DeliveryRecord {
  symbol: string;
  side: string;
  position: number;
  entryPrice: number;
  deliveryPrice: number;
  strike: number;
  fee: number;
  deliveryRpl: number;
  deliveryTime: number;
}

export interface TxLogEntry {
  symbol: string;
  type: string;
  side: string;
  qty: string;
  tradePrice: string;
  cashFlow: number;
  fee: number;
  change: number;
  currency: string;
  transactionTime: number;
  orderLinkId: string;
}

/** Тело запроса POST /v5/order/create — ровно то, что уходит на биржу (и пишется в лог). */
export interface OrderRequest {
  category: 'option';
  symbol: string;
  side: Side;
  orderType: 'Limit' | 'Market';
  timeInForce: 'IOC';
  price?: string;
  qty: string;
  orderLinkId: string;
  /** true — ордер может только уменьшить позицию (закрытие крыла не откроет короткую). */
  reduceOnly?: boolean;
  [k: string]: string | boolean | undefined;
}

export type CreateResult =
  | { ok: true; orderId: string }
  /** definite=true: биржа ответила отказом; false: ответ не получен, судьба ордера неизвестна. */
  | { ok: false; definite: boolean; error: string };

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const TERMINAL = new Set(['Filled', 'Cancelled', 'Rejected', 'PartiallyFilledCanceled', 'Deactivated']);
export const isTerminal = (status: string): boolean => TERMINAL.has(status);

export class Bybit {
  private offsetMs = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly apiSecret: string,
  ) {}

  /** Текущее время по часам биржи, мс. */
  now(): number {
    return Date.now() + this.offsetMs;
  }

  async syncTime(): Promise<number> {
    const t0 = Date.now();
    const res = await this.get<{ timeNano: string }>('/v5/market/time', {}, false);
    const t1 = Date.now();
    const server = Number(BigInt(res.timeNano) / 1_000_000n);
    this.offsetMs = Math.round(server - (t0 + t1) / 2);
    setLogClockOffset(this.offsetMs);
    return this.offsetMs;
  }

  // ---------- транспорт ----------

  private sign(ts: string, payload: string): string {
    return createHmac('sha256', this.apiSecret).update(ts + this.apiKey + RECV_WINDOW + payload).digest('hex');
  }

  private async request<T>(method: 'GET' | 'POST', path: string, params: Params, auth: boolean): Promise<T> {
    const clean = Object.entries(params).filter((e): e is [string, string | number | boolean] => e[1] !== undefined);
    const query = method === 'GET' ? new URLSearchParams(clean.map(([k, v]) => [k, String(v)])).toString() : '';
    const body = method === 'POST' ? JSON.stringify(Object.fromEntries(clean)) : undefined;
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth) {
      const ts = String(this.now());
      headers['X-BAPI-API-KEY'] = this.apiKey;
      headers['X-BAPI-TIMESTAMP'] = ts;
      headers['X-BAPI-RECV-WINDOW'] = RECV_WINDOW;
      headers['X-BAPI-SIGN'] = this.sign(ts, method === 'GET' ? query : body!);
    }
    let res: Response;
    let text: string;
    try {
      res = await fetch(this.baseUrl + path + (query ? '?' + query : ''), {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      text = await res.text();
    } catch (e) {
      throw new TransportError(`${method} ${path}: сеть: ${errText(e)}`);
    }
    let json: { retCode?: number; retMsg?: string; result?: T };
    try {
      json = JSON.parse(text);
    } catch {
      throw new TransportError(`${method} ${path}: HTTP ${res.status}, ответ не JSON`, res.status);
    }
    if (typeof json.retCode !== 'number') {
      throw new TransportError(`${method} ${path}: HTTP ${res.status}, нет retCode в ответе`, res.status);
    }
    if (json.retCode !== 0) throw new BybitApiError(json.retCode, json.retMsg ?? '', path);
    return json.result as T;
  }

  /** Чтение с повторами: сетевые ошибки и временные коды биржи — до 6 попыток с нарастающей паузой. */
  private async get<T>(path: string, params: Params, auth: boolean): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request<T>('GET', path, params, auth);
      } catch (e) {
        // HTTP 4xx (кроме 429) — отказ, который повтором не лечится: неверный ключ, запрет по IP или региону.
        const clientError = e instanceof TransportError && !!e.status && e.status >= 400 && e.status < 500 && e.status !== 429;
        const retriable =
          (e instanceof TransportError && !clientError) || (e instanceof BybitApiError && RETRIABLE_RET_CODES.has(e.retCode));
        const pause = READ_BACKOFF_MS[attempt];
        if (!retriable || pause === undefined) throw e;
        // Промежуточные повторы — DEBUG; окончательную неудачу логирует вызывающий код.
        log.debug(`Ошибка чтения, повтор через ${pause} мс (попытка ${attempt + 1})`, { error: errText(e) });
        await sleep(pause);
        if (e instanceof BybitApiError && e.retCode === 10002 && path !== '/v5/market/time') {
          await this.syncTime().catch(() => undefined);
        }
      }
    }
  }

  private async getAllPages<T>(path: string, params: Params, auth: boolean, maxPages = 20): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const res = await this.get<{ list?: T[]; nextPageCursor?: string }>(path, { ...params, cursor }, auth);
      out.push(...(res.list ?? []));
      if (!res.nextPageCursor || !(res.list ?? []).length) break;
      cursor = res.nextPageCursor;
    }
    return out;
  }

  // ---------- рыночные данные ----------

  /** Все опционы BTC (PreLaunch/Trading/Delivering). Шаг цены и объёма берутся отсюда. */
  async getBtcOptionInstruments(): Promise<Instrument[]> {
    const raw = await this.getAllPages<any>(
      '/v5/market/instruments-info',
      { category: 'option', baseCoin: 'BTC', limit: 1000 },
      false,
    );
    const out: Instrument[] = [];
    for (const i of raw) {
      // Формат: BTC-16NOV26-67000-C-USDT (суффикс расчётной монеты может отсутствовать у старых USDC-опционов).
      const parts = String(i.symbol).split('-');
      const strike = Number(parts[2]);
      if (parts[0] !== 'BTC' || !parts[1] || !Number.isFinite(strike)) continue;
      if (i.optionsType !== 'Call' && i.optionsType !== 'Put') continue;
      out.push({
        symbol: i.symbol,
        type: i.optionsType,
        strike,
        expCode: parts[1],
        status: i.status,
        settleCoin: i.settleCoin,
        deliveryTime: Number(i.deliveryTime),
        deliveryFeeRate: i.deliveryFeeRate,
        tickSize: i.priceFilter?.tickSize,
        minOrderQty: i.lotSizeFilter?.minOrderQty,
        maxOrderQty: i.lotSizeFilter?.maxOrderQty,
        qtyStep: i.lotSizeFilter?.qtyStep,
      });
    }
    return out;
  }

  private static ticker(t: any): Ticker {
    return {
      symbol: t.symbol,
      bid: n(t.bid1Price),
      bidSize: n(t.bid1Size),
      bidIv: n(t.bid1Iv),
      ask: n(t.ask1Price),
      askSize: n(t.ask1Size),
      askIv: n(t.ask1Iv),
      markPrice: n(t.markPrice),
      markIv: n(t.markIv),
      indexPrice: n(t.indexPrice),
      underlyingPrice: n(t.underlyingPrice),
    };
  }

  /** Тикеры всех опционов BTC одной экспирации (expCode вида 16NOV26). */
  async getTickers(expCode: string): Promise<Map<string, Ticker>> {
    const res = await this.get<{ list: any[] }>(
      '/v5/market/tickers',
      { category: 'option', baseCoin: 'BTC', expDate: expCode },
      false,
    );
    return new Map((res.list ?? []).map((t) => [t.symbol as string, Bybit.ticker(t)]));
  }

  async getTicker(symbol: string): Promise<Ticker | undefined> {
    const res = await this.get<{ list: any[] }>('/v5/market/tickers', { category: 'option', symbol }, false);
    const t = (res.list ?? []).find((x) => x.symbol === symbol);
    return t ? Bybit.ticker(t) : undefined;
  }

  /** Стакан опциона: по levels уровней с каждой стороны (биржа отдаёт не больше 25), от лучшей цены к худшей. */
  async getOrderbook(symbol: string, levels: number): Promise<{ bids: BookLevel[]; asks: BookLevel[] }> {
    const res = await this.get<{ b?: [string, string][]; a?: [string, string][] }>(
      '/v5/market/orderbook',
      { category: 'option', symbol, limit: levels },
      false,
    );
    const side = (raw: [string, string][] | undefined) => (raw ?? []).map(([price, size]) => ({ price: n(price), size: n(size) }));
    return { bids: side(res.b), asks: side(res.a) };
  }

  /** Цена поставки по символу; null, если биржа её ещё не опубликовала. */
  async getDeliveryPrice(symbol: string): Promise<{ price: number; time: number } | null> {
    const res = await this.get<{ list: any[] }>('/v5/market/delivery-price', { category: 'option', symbol }, false);
    const r = (res.list ?? []).find((x) => x.symbol === symbol);
    return r && n(r.deliveryPrice) > 0 ? { price: n(r.deliveryPrice), time: n(r.deliveryTime) } : null;
  }

  // ---------- счёт ----------

  async getWallet(): Promise<Wallet> {
    const res = await this.get<{ list: any[] }>('/v5/account/wallet-balance', { accountType: 'UNIFIED' }, true);
    const a = res.list?.[0];
    if (!a) throw new Error('wallet-balance: пустой ответ (нужен единый торговый счёт UNIFIED)');
    return {
      totalEquity: n(a.totalEquity),
      totalWalletBalance: n(a.totalWalletBalance),
      totalAvailableBalance: n(a.totalAvailableBalance),
      totalInitialMargin: n(a.totalInitialMargin),
      totalMaintenanceMargin: n(a.totalMaintenanceMargin),
      accountIMRate: n(a.accountIMRate),
      accountMMRate: n(a.accountMMRate),
      coins: (a.coin ?? []).map((c: any) => ({ coin: c.coin, equity: n(c.equity), walletBalance: n(c.walletBalance) })),
    };
  }

  /**
   * Открытые опционные позиции по BTC. Запрашиваем дважды — без фильтра и с settleCoin=USDT —
   * и объединяем: документация не уточняет, какие позиции возвращаются по умолчанию после перевода
   * опционов на расчёт в USDT, а пропустить позицию здесь нельзя.
   */
  async getBtcOptionPositions(): Promise<Position[]> {
    const variants: Params[] = [{}, { settleCoin: 'USDT' }];
    const bySymbol = new Map<string, Position>();
    for (const extra of variants) {
      const raw = await this.getAllPages<any>('/v5/position/list', { category: 'option', limit: 200, ...extra }, true);
      for (const p of raw) {
        if (!String(p.symbol).startsWith('BTC-') || !(n(p.size) > 0)) continue;
        bySymbol.set(p.symbol, {
          symbol: p.symbol,
          side: p.side,
          size: n(p.size),
          avgPrice: n(p.avgPrice),
          positionIM: String(p.positionIM ?? ''),
          positionMM: String(p.positionMM ?? ''),
          markPrice: n(p.markPrice),
          unrealisedPnl: n(p.unrealisedPnl),
        });
      }
    }
    return [...bySymbol.values()];
  }

  /** Активные (неисполненные) опционные ордера по BTC. Тот же приём с двумя запросами. */
  async getBtcOptionOpenOrders(): Promise<OrderInfo[]> {
    const variants: Params[] = [{}, { settleCoin: 'USDT' }];
    const byId = new Map<string, OrderInfo>();
    for (const extra of variants) {
      const raw = await this.getAllPages<any>(
        '/v5/order/realtime',
        { category: 'option', openOnly: 0, limit: 50, ...extra },
        true,
      );
      for (const o of raw) {
        if (!String(o.symbol).startsWith('BTC-')) continue;
        const info = Bybit.order(o);
        if (!isTerminal(info.orderStatus)) byId.set(info.orderId, info);
      }
    }
    return [...byId.values()];
  }

  private static order(o: any): OrderInfo {
    return {
      orderId: o.orderId,
      orderLinkId: o.orderLinkId,
      symbol: o.symbol,
      side: o.side,
      orderStatus: o.orderStatus,
      price: n(o.price),
      qty: n(o.qty),
      cumExecQty: n(o.cumExecQty),
      avgPrice: n(o.avgPrice),
      cumExecFee: n(o.cumExecFee),
      rejectReason: o.rejectReason ?? '',
      cancelType: o.cancelType ?? '',
      createdTime: n(o.createdTime),
      updatedTime: n(o.updatedTime),
    };
  }

  // ---------- ордера ----------

  /**
   * Отправка ордера: лимитный IOC (price задан) или рыночный (price не задан; биржа сама
   * превращает его в IOC). Ровно одна попытка, без повторов: при неясном исходе вызывающий
   * обязан проверить ордер через findOrder().
   */
  async createOrder(p: OrderRequest): Promise<CreateResult> {
    try {
      const res = await this.request<{ orderId: string }>('POST', '/v5/order/create', { ...p }, true);
      return { ok: true, orderId: res.orderId };
    } catch (e) {
      return { ok: false, definite: e instanceof BybitApiError, error: errText(e) };
    }
  }

  /** Ищет ордер по orderLinkId: сначала в «реальном времени» (включая недавно закрытые), затем в истории. */
  async findOrder(orderLinkId: string): Promise<OrderInfo | null> {
    for (const path of ['/v5/order/realtime', '/v5/order/history']) {
      const res = await this.get<{ list: any[] }>(path, { category: 'option', orderLinkId }, true);
      const o = (res.list ?? []).find((x) => x.orderLinkId === orderLinkId);
      if (o) return Bybit.order(o);
    }
    return null;
  }

  async getExecutions(orderId: string): Promise<Execution[]> {
    const raw = await this.getAllPages<any>('/v5/execution/list', { category: 'option', orderId, limit: 100 }, true);
    return raw
      .filter((x) => x.orderId === orderId)
      .map((x) => ({
        execId: x.execId,
        orderId: x.orderId,
        symbol: x.symbol,
        side: x.side,
        execPrice: n(x.execPrice),
        execQty: n(x.execQty),
        execFee: n(x.execFee),
        feeRate: String(x.feeRate ?? ''),
        feeCurrency: String(x.feeCurrency ?? ''),
        execTime: n(x.execTime),
        isMaker: x.isMaker === true || x.isMaker === 'true',
        execType: x.execType,
        underlyingPrice: String(x.underlyingPrice ?? ''),
        tradeIv: String(x.tradeIv ?? ''),
      }));
  }

  // ---------- расчёт ----------

  /** Записи о поставке по опционам начиная с startMs (фактический итог расчёта по каждой позиции). */
  async getDeliveryRecords(startMs: number): Promise<DeliveryRecord[]> {
    const raw = await this.getAllPages<any>(
      '/v5/asset/delivery-record',
      { category: 'option', startTime: startMs, limit: 50 },
      true,
    );
    return raw.map((r) => ({
      symbol: r.symbol,
      side: r.side,
      position: n(r.position),
      entryPrice: n(r.entryPrice),
      deliveryPrice: n(r.deliveryPrice),
      strike: n(r.strike),
      fee: n(r.fee),
      deliveryRpl: n(r.deliveryRpl),
      deliveryTime: n(r.deliveryTime),
    }));
  }

  /** Журнал операций счёта по опционам за интервал (не длиннее 7 дней) — для сверки денежного итога. */
  async getOptionTxLog(startMs: number, endMs: number): Promise<TxLogEntry[]> {
    const raw = await this.getAllPages<any>(
      '/v5/account/transaction-log',
      { accountType: 'UNIFIED', category: 'option', startTime: startMs, endTime: endMs, limit: 50 },
      true,
    );
    return raw.map((r) => ({
      symbol: r.symbol,
      type: r.type,
      side: r.side,
      qty: String(r.qty ?? ''),
      tradePrice: String(r.tradePrice ?? ''),
      cashFlow: n(r.cashFlow),
      fee: n(r.fee),
      change: n(r.change),
      currency: r.currency,
      transactionTime: n(r.transactionTime),
      orderLinkId: r.orderLinkId ?? '',
    }));
  }
}
