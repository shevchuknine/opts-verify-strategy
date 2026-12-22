// Вход целиком на поддельной бирже: сопоставление IOC по стакану, позиции, ордера.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bot } from '../src/bot.ts';
import type { Bybit, OrderRequest } from '../src/bybit.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { entryMsForDay, expiryMsForDay, type BookLevel } from '../src/logic.ts';
import { StateStore, type DayRecord } from '../src/state.ts';

const DAY = '2026-12-23';
const EXPIRY = expiryMsForDay(DAY);
const ENTRY = entryMsForDay(DAY, 345);
const CW = 'BTC-23DEC26-66500-C-USDT';
const PW = 'BTC-23DEC26-63500-P-USDT';
const AC = 'BTC-23DEC26-65000-C-USDT';
const AP = 'BTC-23DEC26-65000-P-USDT';
type Book = { bids: BookLevel[]; asks: BookLevel[] };
const lv = (...x: [number, number][]): BookLevel[] => x.map(([price, size]) => ({ price, size }));

const deepBooks = (): Record<string, Book> => ({
  [CW]: { bids: lv([5, 9]), asks: lv([10, 0.1], [15, 0.1], [40, 5]) },
  [PW]: { bids: lv([5, 9]), asks: lv([10, 1], [15, 1], [20, 5]) },
  [AC]: { bids: lv([150, 0.04], [145, 0.11], [100, 5]), asks: lv([160, 9]) },
  [AP]: { bids: lv([150, 1], [145, 1], [140, 5]), asks: lv([160, 9]) },
});

class FakeExchange {
  sent: OrderRequest[] = [];
  positions = new Map<string, number>();
  orders = new Map<string, any>();
  /** Вызывается перед сопоставлением n-го ордера (с 0): стакан успел измениться. */
  beforeMatch: (n: number) => void = () => {};
  constructor(public books: Record<string, Book>, public available = 1000) {}
  /** Обычный вход срабатывает на доли секунды позже 05:45:00. */
  time = ENTRY + 300;
  now = () => this.time;
  syncTime = async () => 0;
  getWallet = async () => ({
    totalEquity: this.available, totalWalletBalance: this.available, totalAvailableBalance: this.available,
    totalInitialMargin: 0, totalMaintenanceMargin: 0, accountIMRate: 0, accountMMRate: 0, coins: [],
  });
  getBtcOptionOpenOrders = async () => [];
  getBtcOptionPositions = async () =>
    [...this.positions].filter(([, q]) => q !== 0).map(([symbol, q]) => ({ symbol, side: q > 0 ? 'Buy' : 'Sell', size: Math.abs(q) }));
  getBtcOptionInstruments = async () =>
    [CW, PW, AC, AP].map((symbol) => {
      const [, expCode, strike, t] = symbol.split('-');
      return {
        symbol, type: t === 'C' ? 'Call' : 'Put', strike: Number(strike), expCode, status: 'Trading', settleCoin: 'USDT',
        deliveryTime: EXPIRY, deliveryFeeRate: '0.00015', tickSize: '5', minOrderQty: '0.01', maxOrderQty: '500', qtyStep: '0.01',
      };
    });
  getTicker = async (symbol: string) => {
    const b = this.books[symbol]!;
    return {
      symbol, bid: b.bids[0]?.price ?? 0, bidSize: b.bids[0]?.size ?? 0, ask: b.asks[0]?.price ?? 0, askSize: b.asks[0]?.size ?? 0,
      bidIv: 0, askIv: 0, markPrice: 0, markIv: 0, indexPrice: 65010, underlyingPrice: 65010,
    };
  };
  getTickers = async () => new Map(await Promise.all(Object.keys(this.books).map(async (s) => [s, await this.getTicker(s)] as const)));
  getOrderbook = async (symbol: string, n: number) => {
    const b = this.books[symbol]!;
    return structuredClone({ bids: b.bids.slice(0, n), asks: b.asks.slice(0, n) });
  };
  createOrder = async (r: OrderRequest) => {
    this.beforeMatch(this.sent.length);
    this.sent.push(r);
    const buy = r.side === 'Buy';
    const side = buy ? 'asks' : 'bids';
    const limit = r.price === undefined ? (buy ? Infinity : 0) : Number(r.price);
    let left = Number(r.qty);
    let value = 0;
    for (const l of this.books[r.symbol]![side]) {
      if (buy ? l.price > limit : l.price < limit) break;
      const take = Math.min(left, l.size);
      l.size = Number((l.size - take).toFixed(10));
      left = Number((left - take).toFixed(10));
      value += take * l.price;
    }
    this.books[r.symbol]![side] = this.books[r.symbol]![side].filter((l) => l.size > 0);
    const filled = Number((Number(r.qty) - left).toFixed(10));
    const pos = (this.positions.get(r.symbol) ?? 0) + (buy ? filled : -filled);
    this.positions.set(r.symbol, Number(pos.toFixed(10)));
    this.orders.set(r.orderLinkId, {
      orderId: r.orderLinkId, orderStatus: left > 0 ? 'Cancelled' : 'Filled', cumExecQty: filled,
      avgPrice: filled ? value / filled : 0, cumExecFee: 0, rejectReason: '', cancelType: '',
    });
    return { ok: true as const, orderId: r.orderLinkId };
  };
  findOrder = async (id: string) => this.orders.get(id) ?? null;
  getExecutions = async (id: string) => {
    const o = this.orders.get(id);
    return [{ execQty: o.cumExecQty, execPrice: o.avgPrice, execFee: 0, feeCurrency: 'USDT', execTime: this.now() }];
  };
}

const baseCfg: Config = {
  apiKey: 'k', apiSecret: 's', baseUrl: '', entryTimeUtc: '05:45', entryMinutes: 345,
  wingDistance: 1500, tradingDeposit: 500, marginPerLot: 25, bookLevelsAway: 0,
  stateFile: '', logLevel: 'info',
};

const newStore = () => new StateStore(join(mkdtempSync(join(tmpdir(), 'entry-')), 'state.json'));

/** Внутренности бота для тестов: шаг цикла, вход и паузы, которые в тестах не ждём. */
interface BotInternals {
  doEntry(day: string, expiryMs: number): Promise<void>;
  tick(): Promise<{ at: number; why: string }>;
  pause(ms: number): Promise<void>;
}

function makeBot(ex: FakeExchange, store: StateStore, cfg: Partial<Config> = {}) {
  const bot = new Bot({ ...baseCfg, ...cfg }, ex as unknown as Bybit, store, new AbortController().signal);
  const inner = bot as unknown as BotInternals;
  const pauses: number[] = [];
  inner.pause = async (ms) => void pauses.push(ms);
  return { bot, inner, pauses };
}

async function enter(ex: FakeExchange, cfg: Partial<Config> = {}): Promise<DayRecord> {
  const store = newStore();
  await makeBot(ex, store, cfg).inner.doEntry(DAY, EXPIRY);
  // Инвариант при любом исходе: проданное покрыто крылом своей стороны.
  const p = (s: string) => ex.positions.get(s) ?? 0;
  assert.ok(p(CW) + p(AC) >= -1e-9, 'непокрытый колл');
  assert.ok(p(PW) + p(AP) >= -1e-9, 'непокрытый пут');
  return store.state.days[DAY]!;
}
const orders = (ex: FakeExchange) => ex.sent.map((o) => [o.symbol, o.side, o.price, o.qty]);

test('вход: максимум 0.2 BTC помещается в 3 уровня, цена — последний разрешённый уровень', async () => {
  const ex = new FakeExchange(deepBooks());
  const rec = await enter(ex, { bookLevelsAway: 2 });
  assert.deepEqual(orders(ex), [
    [CW, 'Buy', '40', '0.20'],
    [PW, 'Buy', '20', '0.20'],
    [AC, 'Sell', '100', '0.20'],
    [AP, 'Sell', '140', '0.20'],
  ]);
  assert.equal(rec.orders[0]!.avgPrice, 12.5); // исполнилось по 10 и 15, а не по пределу 40
  assert.equal(rec.orders[0]!.bestPrice, 10);
  assert.equal(rec.entry!.complete, true);
  assert.equal((rec.snapshot!.sizing as any).limitedBy, null);
});

test('вход: размер режет самая тонкая нога в пределах уровней', async () => {
  const one = new FakeExchange(deepBooks());
  await enter(one, { bookLevelsAway: 0 });
  assert.deepEqual(one.sent.map((o) => o.qty), ['0.04', '0.04', '0.04', '0.04']);
  const two = new FakeExchange(deepBooks());
  const rec = await enter(two, { bookLevelsAway: 1 });
  assert.deepEqual(two.sent.map((o) => o.qty), ['0.15', '0.15', '0.15', '0.15']);
  assert.equal((rec.snapshot!.sizing as any).limitedBy, 'ATM-колл');
});

test('вход: свободных средств меньше депозита — пропуск без ордеров, ровно депозит — вход', async () => {
  const poor = new FakeExchange(deepBooks(), 499.99);
  const rec = await enter(poor, { bookLevelsAway: 2 });
  assert.equal(rec.phase, 'skipped');
  assert.match(rec.skipReason!, /свободно 499.99 \$, меньше TRADING_DEPOSIT 500/);
  assert.equal(poor.sent.length, 0);
  const exact = new FakeExchange(deepBooks(), 500);
  await enter(exact, { bookLevelsAway: 2 });
  assert.equal(exact.sent[0]!.qty, '0.20');
});

test('вход: в стакане меньше минимального лота — пропуск без ордеров', async () => {
  const books = deepBooks();
  books[AC]!.bids = lv([150, 0.005]);
  const ex = new FakeExchange(books);
  const rec = await enter(ex);
  assert.equal(rec.phase, 'skipped');
  assert.match(rec.skipReason!, /ATM-колл/);
  assert.equal(ex.sent.length, 0);
});

test('вход: колл-крыло недобрано — пут-крыло и ATM берутся на купленный объём', async () => {
  const ex = new FakeExchange(deepBooks());
  ex.beforeMatch = (n) => {
    if (n === 0) ex.books[CW]!.asks = lv([10, 0.15]);
  };
  const rec = await enter(ex, { bookLevelsAway: 2 });
  assert.deepEqual(Object.fromEntries(ex.positions), { [CW]: 0.15, [PW]: 0.15, [AC]: -0.15, [AP]: -0.15 });
  assert.equal(rec.phase, 'open');
  assert.equal(rec.entry!.complete, true);
  assert.match(rec.notes[0]!, /снижен до 0.15 BTC$/);
});

test('вход: пут-крыло недобрано — ATM по меньшему крылу, излишек колла остаётся', async () => {
  const ex = new FakeExchange(deepBooks());
  ex.beforeMatch = (n) => {
    if (n === 1) ex.books[PW]!.asks = lv([10, 0.15]);
  };
  const rec = await enter(ex, { bookLevelsAway: 2 });
  assert.deepEqual(Object.fromEntries(ex.positions), { [CW]: 0.2, [PW]: 0.15, [AC]: -0.15, [AP]: -0.15 });
  assert.ok(!ex.sent.some((o) => o.orderType === 'Market'));
  assert.equal(rec.closeWings, false);
  assert.match(rec.notes[0]!, /лишние 0.05 колл-крыла/);
});

test('вход: пут-крыло не куплено совсем — продаж нет, колл-крыло закрывается по рынку', async () => {
  const ex = new FakeExchange(deepBooks());
  ex.beforeMatch = (n) => {
    if (n === 1) ex.books[PW]!.asks = [];
  };
  const rec = await enter(ex, { bookLevelsAway: 2 });
  assert.ok(!ex.sent.some((o) => o.symbol === AC || o.symbol === AP));
  assert.equal(ex.sent.at(-1)!.orderType, 'Market');
  assert.equal(ex.positions.get(CW), 0);
  assert.match(rec.skipReason!, /крылья/);
});

test('вход: ни одно крыло не куплено — пропуск без позиции', async () => {
  const ex = new FakeExchange(deepBooks());
  ex.beforeMatch = () => {
    ex.books[CW]!.asks = [];
  };
  const rec = await enter(ex, { bookLevelsAway: 2 });
  assert.equal(rec.phase, 'skipped');
  assert.equal(ex.sent.length, 1);
});

test('вход: ATM продан частично — остаток идёт повторами по свежему стакану', async () => {
  const ex = new FakeExchange(deepBooks());
  ex.beforeMatch = (n) => {
    if (n === 2) ex.books[AC]!.bids = lv([150, 0.05]);
    if (n === 4) ex.books[AC]!.bids = lv([120, 1]);
  };
  // Между попытками стакан восстанавливается: иначе повтору нечего читать.
  const orig = ex.getOrderbook;
  ex.getOrderbook = async (s, n) => {
    if (s === AC && ex.books[AC]!.bids.length === 0) ex.books[AC]!.bids = lv([120, 1]);
    return orig(s, n);
  };
  const rec = await enter(ex, { bookLevelsAway: 2 });
  assert.deepEqual(orders(ex).at(-1), [AC, 'Sell', '120', '0.15']);
  assert.equal(ex.positions.get(AC), -0.2);
  assert.equal(rec.entry!.complete, true);
});

test('вход: ATM — первая попытка и 5 повторов с паузой 10 с', async () => {
  const ex = new FakeExchange(deepBooks());
  const { inner, pauses } = makeBot(ex, newStore());
  const orig = ex.getOrderbook;
  ex.getOrderbook = async (s, n) => {
    if (s === AC) ex.books[AC]!.bids = lv([150, 1]);
    return orig(s, n);
  };
  // К моменту сопоставления bid каждый раз уходит ниже лимита.
  ex.beforeMatch = () => {
    ex.books[AC]!.bids = lv([1, 1]);
  };
  await inner.doEntry(DAY, EXPIRY);
  assert.equal(ex.sent.filter((o) => o.symbol === AC).length, 6);
  assert.equal(pauses.filter((ms) => ms === 10_000).length, 5);
});

test('цикл: штатный вход чуть позже 05:45 состоялся', async () => {
  const ex = new FakeExchange(deepBooks());
  ex.time = ENTRY - 600_000;
  const store = newStore();
  const { bot, inner } = makeBot(ex, store);
  await bot.start();
  assert.equal((await inner.tick()).at, ENTRY);
  ex.time = ENTRY + 4_000;
  await inner.tick();
  assert.equal(store.state.days[DAY]!.phase, 'open');
  assert.equal(ex.sent.length, 4);
});

test('цикл: запуск после 05:45 — пропуск дня, следующий вход завтра', async () => {
  const ex = new FakeExchange(deepBooks());
  ex.time = ENTRY + 30_000; // в пределах допуска штатного входа, но бот только что запущен
  const store = newStore();
  const { bot, inner } = makeBot(ex, store);
  await bot.start();
  await inner.tick();
  assert.equal(store.state.days[DAY]!.phase, 'skipped');
  assert.match(store.state.days[DAY]!.skipReason!, /после времени входа/);
  assert.equal(ex.sent.length, 0);
  assert.equal((await inner.tick()).at, ENTRY + 86_400_000);
});

test('цикл: бот запущен вовремя, но в 05:45 биржа недоступна — пропуск дня', async () => {
  const ex = new FakeExchange(deepBooks());
  ex.time = ENTRY - 600_000;
  const store = newStore();
  const { bot, inner } = makeBot(ex, store);
  await bot.start();
  ex.time = ENTRY + 1_000;
  const orig = ex.getBtcOptionPositions;
  ex.getBtcOptionPositions = async () => {
    throw new Error('сеть');
  };
  await assert.rejects(inner.tick());
  assert.equal(store.state.days[DAY], undefined);
  ex.getBtcOptionPositions = orig;
  ex.time = ENTRY + 300_000;
  await inner.tick();
  assert.match(store.state.days[DAY]!.skipReason!, /пропущено/);
  assert.equal(ex.sent.length, 0);
});

test('старт: API недоступен — ошибка, которая завершает процесс', async () => {
  for (const method of ['syncTime', 'getWallet', 'getBtcOptionInstruments', 'getTickers', 'getOrderbook'] as const) {
    const ex = new FakeExchange(deepBooks());
    ex[method] = async () => {
      throw new Error('API недоступен');
    };
    await assert.rejects(makeBot(ex, newStore()).bot.start(), /проверка API при старте не прошла: API недоступен/);
  }
});

test('сбой любого запроса к бирже во время входа: процесс жив, проданное покрыто, день закрыт для новых входов', async () => {
  const methods = [
    'getBtcOptionPositions', 'getBtcOptionOpenOrders', 'getBtcOptionInstruments', 'getTickers', 'getTicker',
    'getWallet', 'getOrderbook', 'createOrder', 'findOrder', 'getExecutions',
  ] as const;
  const seen = new Set<string>();
  // k — номер запроса, начиная с которого биржа «падает»: на один запрос или насовсем.
  for (const forever of [false, true]) {
    for (let k = 0; ; k++) {
      const ex = new FakeExchange(deepBooks());
      const store = newStore();
      const { inner } = makeBot(ex, store);
      let calls = 0;
      let fired = false;
      for (const m of methods) {
        const orig = ex[m].bind(ex) as (...a: unknown[]) => Promise<unknown>;
        (ex as unknown as Record<string, unknown>)[m] = async (...a: unknown[]) => {
          const n = calls++;
          if (n === k || (forever && n > k)) {
            fired = true;
            seen.add(m);
            // Ордер исполнился, но ответ потерян — худший случай для отправки.
            if (m === 'createOrder') {
              await orig(...a);
              return { ok: false, definite: false, error: 'таймаут' };
            }
            throw new Error('обрыв связи');
          }
          return orig(...a);
        };
      }
      const realNow = Date.now;
      let skew = 0;
      Date.now = () => realNow() + (skew += 5_000); // ожидание исхода ордера не тянем в реальном времени
      let threw = false;
      try {
        await inner.tick().catch(() => (threw = true)); // такие ошибки ловит основной цикл
      } finally {
        Date.now = realNow;
      }
      const p = (s: string) => ex.positions.get(s) ?? 0;
      assert.ok(p(CW) + p(AC) >= -1e-9 && p(PW) + p(AP) >= -1e-9, `непокрытая продажа, сбой на запросе ${k}`);
      if (threw) assert.equal(ex.sent.length, 0, `исключение из входа после отправки ордера, запрос ${k}`);
      else assert.ok(['open', 'skipped'].includes(store.state.days[DAY]!.phase), `день завис, запрос ${k}`);
      if (!fired) break;
    }
  }
  assert.ok(seen.has('createOrder') && seen.has('findOrder') && seen.has('getExecutions'));
});

test('рестарт после 05:45 с открытой сделкой: новых ордеров нет, сделка ждёт расчёта', async () => {
  const ex = new FakeExchange(deepBooks());
  const store = newStore();
  await makeBot(ex, store).inner.doEntry(DAY, EXPIRY);
  assert.equal(ex.sent.length, 4);
  ex.time = ENTRY + 1_800_000;
  const { bot, inner } = makeBot(ex, store);
  await bot.start();
  const wake = await inner.tick();
  assert.equal(store.state.days[DAY]!.phase, 'open');
  assert.equal(ex.sent.length, 4);
  assert.match(wake.why, /расчёт позиции/);
});

test('рестарт посреди входа: повторного входа нет, исполненное остаётся в сделке', async () => {
  const ex = new FakeExchange(deepBooks());
  const store = newStore();
  await makeBot(ex, store).inner.doEntry(DAY, EXPIRY);
  store.state.days[DAY]!.phase = 'entering';
  ex.time = ENTRY + 60_000;
  const { bot, inner } = makeBot(ex, store);
  await bot.start();
  await inner.tick();
  assert.equal(store.state.days[DAY]!.phase, 'open');
  assert.equal(ex.sent.length, 4);
});

test('конфиг: депозит и маржа обязательны, уровни 0–24', () => {
  const saved = { ...process.env };
  const load = (env: Record<string, string>) => {
    process.env = { BYBIT_API_KEY: 'k', BYBIT_API_SECRET: 's', ...env };
    try {
      return loadConfig('/нет-такого-файла');
    } finally {
      process.env = saved;
    }
  };
  const c = load({ TRADING_DEPOSIT: '500', MARGIN_PER_LOT: '25', BOOK_LEVELS_AWAY: '3' });
  assert.deepEqual([c.tradingDeposit, c.marginPerLot, c.bookLevelsAway], [500, 25, 3]);
  const size = { TRADING_DEPOSIT: '500', MARGIN_PER_LOT: '25' };
  assert.equal(load(size).bookLevelsAway, 0);
  assert.throws(() => load({ MARGIN_PER_LOT: '25' }), /TRADING_DEPOSIT не задан/);
  assert.throws(() => load({ TRADING_DEPOSIT: '500' }), /MARGIN_PER_LOT не задан/);
  assert.throws(() => load({ TRADING_DEPOSIT: '20', MARGIN_PER_LOT: '25' }), /меньше MARGIN_PER_LOT/);
  assert.throws(() => load({ ...size, BOOK_LEVELS_AWAY: '25' }), /не больше 24/);
  assert.throws(() => load({ ...size, BOOK_LEVELS_AWAY: '1.5' }), /целым/);
});
