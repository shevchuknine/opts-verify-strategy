// Чистая логика стратегии: без сети, без часов, без файлов. Покрыта тестами в test/.

export type OptType = 'Call' | 'Put';
export type Side = 'Buy' | 'Sell';

/** Нога позиции: qty со знаком (+ куплено, − продано). */
export interface Leg {
  symbol: string;
  type: OptType;
  strike: number;
  qty: number;
}

export interface Quote {
  bid: number;
  bidSize: number;
  ask: number;
  askSize: number;
}

/** Минимальный набор полей исполненного ордера, нужный для расчётов. */
export interface Fill {
  symbol: string;
  type: OptType;
  strike: number;
  side: Side;
  filledQty: number;
  avgPrice: number;
  fee: number;
}

const EPS = 1e-9;
const DAY_MS = 86_400_000;

// ---------- время ----------

/** 'YYYY-MM-DD' в UTC. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function dayStartMs(day: string): number {
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(ms)) throw new Error(`Некорректная дата: ${day}`);
  return ms;
}

export function nextDay(day: string): string {
  return utcDay(dayStartMs(day) + DAY_MS);
}

/** Экспирация дневных опционов Bybit: 08:00 UTC указанного дня. */
export function expiryMsForDay(day: string): number {
  return dayStartMs(day) + 8 * 3_600_000;
}

/** 'ЧЧ:ММ' -> минуты от полуночи. Бросает ошибку при неверном формате. */
export function parseHhMm(s: string): number {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(s.trim());
  if (!m) throw new Error(`Некорректное время (нужно ЧЧ:ММ): ${s}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function entryMsForDay(day: string, entryMinutes: number): number {
  return dayStartMs(day) + entryMinutes * 60_000;
}

// ---------- шаги цены и объёма ----------

export function decimalsOf(step: string): number {
  const i = step.indexOf('.');
  return i < 0 ? 0 : step.length - i - 1;
}

/** Форматирует число с точностью шага (для полей price/qty в запросе). */
export function fmtStep(value: number, step: string): string {
  return value.toFixed(decimalsOf(step));
}

export function isMultipleOf(value: number, step: number): boolean {
  if (!(step > 0)) return false;
  const k = value / step;
  return Math.abs(k - Math.round(k)) < 1e-6;
}

/** Округление объёма вниз до шага (защита от 0.30000000000000004). */
export function floorToStep(value: number, step: number): number {
  const k = Math.floor(value / step + 1e-6);
  return Number((k * step).toFixed(10));
}

/** Проверка объёма по фильтру инструмента. null — всё в порядке, иначе причина. */
export function checkQty(qty: number, minQty: number, maxQty: number, step: number): string | null {
  if (!(qty > 0)) return `объём ${qty} должен быть положительным`;
  if (qty < minQty - EPS) return `объём ${qty} меньше минимального ${minQty}`;
  if (qty > maxQty + EPS) return `объём ${qty} больше максимального ${maxQty}`;
  if (!isMultipleOf(qty, step)) return `объём ${qty} не кратен шагу ${step}`;
  return null;
}

// ---------- выбор страйков ----------

/** K0: страйк, ближайший к underlying. При равенстве расстояний — меньший страйк. */
export function selectAtmStrike(strikes: readonly number[], underlying: number): number | null {
  if (!(underlying > 0)) return null;
  let best: number | null = null;
  for (const k of strikes) {
    if (best === null) {
      best = k;
      continue;
    }
    const d = Math.abs(k - underlying);
    const bd = Math.abs(best - underlying);
    if (d < bd - EPS || (Math.abs(d - bd) <= EPS && k < best)) best = k;
  }
  return best;
}

/**
 * Кандидаты на крыло в порядке предпочтения. Первый — страйк ровно K0±distance,
 * а если его нет, ближайший более дальний. Затем ещё не более maxExtraSteps более дальних.
 * Страйки ближе, чем distance, не возвращаются никогда.
 */
export function wingCandidates(
  strikes: readonly number[],
  k0: number,
  distance: number,
  type: OptType,
  maxExtraSteps: number,
): number[] {
  const uniq = [...new Set(strikes)];
  const sorted =
    type === 'Call'
      ? uniq.filter((k) => k >= k0 + distance - EPS).sort((a, b) => a - b)
      : uniq.filter((k) => k <= k0 - distance + EPS && k > 0).sort((a, b) => b - a);
  return sorted.slice(0, 1 + Math.max(0, maxExtraSteps));
}

/** Можно ли купить крыло по этой котировке: ask есть, не дороже предела, есть объём. */
export function isWingBuyable(q: Quote | undefined, maxPrice: number): boolean {
  return !!q && q.ask > 0 && q.askSize > 0 && q.ask <= maxPrice + EPS;
}

/** Первый кандидат, который можно купить; null, если такого нет. */
export function pickWing(
  candidates: readonly number[],
  quoteByStrike: ReadonlyMap<number, Quote>,
  maxPrice: number,
): number | null {
  for (const k of candidates) if (isWingBuyable(quoteByStrike.get(k), maxPrice)) return k;
  return null;
}

export function hasBid(q: Quote | undefined): boolean {
  return !!q && q.bid > 0 && q.bidSize > 0;
}

// ---------- решение о пропуске ----------

export interface SkipInput {
  nowMs: number;
  expiryMs: number;
  minMinutesToExpiry: number;
  alreadyHandledToday: boolean;
  /** Число открытых опционных позиций по BTC; undefined — ещё не проверяли. */
  openPositions?: number;
  /** Число открытых опционных ордеров по BTC. */
  openOrders?: number;
  /** Есть ли инструменты нужной экспирации и страйк K0 с коллом и путом. */
  atmFound?: boolean;
  atmCallHasBid?: boolean;
  atmPutHasBid?: boolean;
  callWingStrike?: number | null;
  putWingStrike?: number | null;
  qtyProblem?: string | null;
}

/**
 * Причина пропуска дня или null, если входить можно. Поля, равные undefined,
 * не проверяются — так функцию можно вызывать по мере получения данных.
 */
export function skipReason(i: SkipInput): string | null {
  if (i.alreadyHandledToday) return 'сегодня вход уже был (или день уже пропущен)';
  const minutesLeft = (i.expiryMs - i.nowMs) / 60_000;
  if (minutesLeft < i.minMinutesToExpiry) {
    return `до экспирации ${minutesLeft.toFixed(1)} мин, меньше минимума ${i.minMinutesToExpiry}`;
  }
  if (i.openPositions !== undefined && i.openPositions > 0) {
    return `на счёте уже есть открытые опционные позиции по BTC (${i.openPositions})`;
  }
  if (i.openOrders !== undefined && i.openOrders > 0) {
    return `на счёте есть открытые опционные ордера по BTC (${i.openOrders})`;
  }
  if (i.atmFound === false) return 'нет торгуемых опционов нужной экспирации со страйком около денег';
  if (i.qtyProblem) return `объём не проходит фильтр инструмента: ${i.qtyProblem}`;
  if (i.atmCallHasBid === false) return 'нет bid у продаваемого колла K0';
  if (i.atmPutHasBid === false) return 'нет bid у продаваемого пута K0';
  if (i.callWingStrike === null) return 'нет доступного колл-крыла (ask отсутствует или выше предела)';
  if (i.putWingStrike === null) return 'нет доступного пут-крыла (ask отсутствует или выше предела)';
  return null;
}

// ---------- защита от непокрытой продажи ----------

/**
 * Сколько ещё можно продать опциона K0, не превысив купленное крыло той же стороны.
 * wingLong и atmShort — фактические размеры позиций (неотрицательные).
 */
export function sellableQty(target: number, alreadySold: number, wingLong: number, atmShort: number, step: number): number {
  const byTarget = target - alreadySold;
  const byCover = wingLong - atmShort;
  return Math.max(0, floorToStep(Math.min(byTarget, byCover), step));
}

/**
 * Надо ли закрывать купленные крылья: да, если позиция есть и в ней нет ни одной проданной ноги
 * (одиночное крыло, либо оба крыла без единой исполненной продажи). Если продана хотя бы одна
 * нога, крылья её покрывают — закрывать их нельзя.
 */
export function shouldCloseWings(legs: readonly Leg[]): boolean {
  return legs.length > 0 && legs.every((l) => l.qty > EPS);
}

// ---------- расчёты позиции ----------

export function intrinsic(type: OptType, strike: number, price: number): number {
  return Math.max(0, type === 'Call' ? price - strike : strike - price);
}

/** Сворачивает исполнения в ноги (qty со знаком), ноги с нулевым итогом отбрасываются. */
export function legsFromFills(fills: readonly Fill[]): Leg[] {
  const m = new Map<string, Leg>();
  for (const f of fills) {
    if (!(f.filledQty > 0)) continue;
    const leg = m.get(f.symbol) ?? { symbol: f.symbol, type: f.type, strike: f.strike, qty: 0 };
    leg.qty = Number((leg.qty + (f.side === 'Buy' ? f.filledQty : -f.filledQty)).toFixed(10));
    m.set(f.symbol, leg);
  }
  return [...m.values()].filter((l) => Math.abs(l.qty) > EPS);
}

export interface Premiums {
  /** Получено от продаж, $ */
  sold: number;
  /** Уплачено за покупки, $ */
  bought: number;
  /** sold − bought */
  netCredit: number;
  /** Сумма торговых комиссий, $ */
  fees: number;
}

export function premiums(fills: readonly Fill[]): Premiums {
  let sold = 0;
  let bought = 0;
  let fees = 0;
  for (const f of fills) {
    if (!(f.filledQty > 0)) continue;
    const v = f.filledQty * f.avgPrice;
    if (f.side === 'Sell') sold += v;
    else bought += v;
    fees += f.fee;
  }
  return { sold, bought, netCredit: sold - bought, fees };
}

/** Выплата по всем ногам при цене поставки price (без премий и комиссий). */
export function payoffAt(legs: readonly Leg[], price: number): number {
  let s = 0;
  for (const l of legs) s += l.qty * intrinsic(l.type, l.strike, price);
  return s;
}

/**
 * Максимальный убыток позиции при удержании до расчёта, $ (положительное число = убыток).
 * netCash — чистый денежный поток входа: премии полученные − уплаченные − комиссии.
 * Infinity, если проданных коллов больше, чем купленных (риск не ограничен).
 * Отрицательное значение означает гарантированную прибыль.
 */
export function maxLoss(legs: readonly Leg[], netCash: number): number {
  const netCalls = legs.filter((l) => l.type === 'Call').reduce((a, l) => a + l.qty, 0);
  if (netCalls < -EPS) return Infinity;
  // Выплата кусочно-линейна: минимум достигается в 0 или на одном из страйков.
  let worst = payoffAt(legs, 0);
  for (const l of legs) worst = Math.min(worst, payoffAt(legs, l.strike));
  return 0 - (netCash + worst);
}

export interface LegPayout {
  symbol: string;
  qty: number;
  payout: number;
}

export interface DayResult {
  netCredit: number;
  tradeFees: number;
  payouts: LegPayout[];
  payoutTotal: number;
  deliveryFee: number;
  pnl: number;
}

/** Итог дня: чистая премия − торговые комиссии + выплаты при расчёте − комиссия за поставку. */
export function dayResult(fills: readonly Fill[], deliveryPrice: number, deliveryFee: number): DayResult {
  const p = premiums(fills);
  const legs = legsFromFills(fills);
  const payouts = legs.map((l) => ({
    symbol: l.symbol,
    qty: l.qty,
    payout: l.qty * intrinsic(l.type, l.strike, deliveryPrice),
  }));
  const payoutTotal = payouts.reduce((a, x) => a + x.payout, 0);
  return {
    netCredit: p.netCredit,
    tradeFees: p.fees,
    payouts,
    payoutTotal,
    deliveryFee,
    pnl: p.netCredit - p.fees + payoutTotal - deliveryFee,
  };
}

// ---------- теневая позиция (потенциальный PnL при пропуске из-за дорогих крыльев) ----------

/**
 * Ставки для оценки комиссий Bybit по опционам (справка «Options Trading: Fees Explained»):
 * торговая = min(ставка × индекс, предел × цена опциона) × объём;
 * поставка = min(ставка × индекс, предел × внутренняя стоимость) × объём — только по исполненным ногам.
 */
export interface FeeRates {
  /** Ставка taker (все ордера входа — IOC по ask/bid). */
  tradeRate: number;
  /** Предел торговой комиссии в долях цены опциона (7% у обычных счетов). */
  tradeCap: number;
  /** Ставка поставки (deliveryFeeRate из instruments-info). */
  deliveryRate: number;
  /** Предел комиссии за поставку в долях внутренней стоимости (12.5%). */
  deliveryCap: number;
}

export const DEFAULT_TAKER_RATE = 0.0003;
export const TRADE_FEE_CAP = 0.07;
export const DELIVERY_FEE_CAP = 0.125;

/** Оценка торговой комиссии одного исполнения, $. */
export function estTradeFee(price: number, indexPrice: number, qty: number, r: FeeRates): number {
  return Math.min(r.tradeRate * indexPrice, r.tradeCap * price) * qty;
}

/** Оценка комиссии за поставку по ногам при цене поставки price (она же — индекс для ставки), $. */
export function estDeliveryFee(legs: readonly Leg[], price: number, r: FeeRates): number {
  let s = 0;
  for (const l of legs) {
    const iv = intrinsic(l.type, l.strike, price);
    if (iv > 0) s += Math.min(r.deliveryRate * price, r.deliveryCap * iv) * Math.abs(l.qty);
  }
  return s;
}

/** Нога теневого входа: символ, страйк и цена из снимка рынка. */
export interface ShadowLegQuote {
  symbol: string;
  type: OptType;
  strike: number;
  price: number;
}

/**
 * Условные исполнения теневого входа — как в DRY_RUN: крылья куплены по ask, K0 продан по bid,
 * объём целиком; комиссии — оценка по ставкам биржи.
 */
export function shadowFills(
  wings: readonly ShadowLegQuote[],
  sells: readonly ShadowLegQuote[],
  qty: number,
  indexPrice: number,
  r: FeeRates,
): Fill[] {
  const fill = (l: ShadowLegQuote, side: Side): Fill => ({
    symbol: l.symbol,
    type: l.type,
    strike: l.strike,
    side,
    filledQty: qty,
    avgPrice: l.price,
    fee: estTradeFee(l.price, indexPrice, qty, r),
  });
  return [...wings.map((w) => fill(w, 'Buy')), ...sells.map((s) => fill(s, 'Sell'))];
}

/** Округление денежных величин для лога (не для расчётов). */
export function r2(x: number): number {
  return Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : x;
}
