import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkQty,
  dayResult,
  DELIVERY_FEE_CAP,
  estDeliveryFee,
  estTradeFee,
  shadowFills,
  TRADE_FEE_CAP,
  type FeeRates,
  entryMsForDay,
  expiryMsForDay,
  floorToStep,
  fmtStep,
  hasBid,
  isWingBuyable,
  legsFromFills,
  maxLoss,
  nextDay,
  parseHhMm,
  pickWing,
  premiums,
  selectAtmStrike,
  sellableQty,
  shouldCloseWings,
  skipReason,
  utcDay,
  wingCandidates,
  type Fill,
  type Quote,
} from '../src/logic.ts';

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const q = (bid: number, ask: number, bidSize = 1, askSize = 1): Quote => ({ bid, ask, bidSize, askSize });

// Страйки, как на реальной дневной экспирации Bybit (шаг 250 у денег, реже по краям).
const STRIKES = [
  57000, 59000, 60000, 61000, 61500, 62000, 62500, 63000, 63500, 64000, 64500, 64750, 65000, 65250, 65500, 65750,
  66000, 66250, 66500, 66750, 67000, 67250, 67500, 67750, 68000, 68250, 68500, 68750, 69000, 69250, 69500, 69750,
  70000, 70250, 70500, 70750, 71000, 71250, 71750, 72250, 72500, 73500, 74000, 75000, 76000, 77000,
];

test('время: день, экспирация, вход', () => {
  assert.equal(utcDay(Date.UTC(2026, 10, 16, 23, 59, 59)), '2026-11-16');
  assert.equal(nextDay('2026-12-31'), '2027-01-01');
  assert.equal(expiryMsForDay('2026-11-16'), Date.UTC(2026, 10, 16, 8, 0, 0));
  assert.equal(parseHhMm('05:45'), 345);
  assert.equal(entryMsForDay('2026-11-16', 345), Date.UTC(2026, 10, 16, 5, 45, 0));
  assert.throws(() => parseHhMm('25:00'));
  assert.throws(() => parseHhMm('5.45'));
});

test('шаги цены и объёма', () => {
  assert.equal(fmtStep(30, '5'), '30');
  assert.equal(fmtStep(0.01, '0.01'), '0.01');
  assert.equal(fmtStep(0.1 + 0.2, '0.01'), '0.30');
  assert.equal(floorToStep(0.1 + 0.2, 0.01), 0.3);
  assert.equal(floorToStep(0.019, 0.01), 0.01);
  assert.equal(checkQty(0.01, 0.01, 500, 0.01), null);
  assert.match(checkQty(0.005, 0.01, 500, 0.01)!, /меньше минимального/);
  assert.match(checkQty(0.015, 0.01, 500, 0.01)!, /не кратен/);
  assert.match(checkQty(501, 0.01, 500, 0.01)!, /больше максимального/);
  assert.match(checkQty(0, 0.01, 500, 0.01)!, /положительным/);
});

test('K0: ближайший страйк, при равенстве — меньший', () => {
  assert.equal(selectAtmStrike(STRIKES, 65371.1), 65250);
  assert.equal(selectAtmStrike(STRIKES, 65376), 65500);
  assert.equal(selectAtmStrike(STRIKES, 65375), 65250); // ровно посередине
  assert.equal(selectAtmStrike(STRIKES, 10), 57000);
  assert.equal(selectAtmStrike(STRIKES, 999999), 77000);
  assert.equal(selectAtmStrike([], 65000), null);
  assert.equal(selectAtmStrike(STRIKES, 0), null);
  assert.equal(selectAtmStrike(STRIKES, NaN), null);
});

test('кандидаты на крыло: точный страйк и 4 шага дальше', () => {
  assert.deepEqual(wingCandidates(STRIKES, 65250, 1500, 'Call', 4), [66750, 67000, 67250, 67500, 67750]);
  assert.deepEqual(wingCandidates(STRIKES, 65250, 1500, 'Put', 4), [63500, 63000, 62500, 62000, 61500]);
});

test('кандидаты на крыло: нет точного страйка — ближайший более дальний, никогда не ближе', () => {
  // K0=70000: 71500 нет -> 71750; 68500 есть.
  assert.deepEqual(wingCandidates(STRIKES, 70000, 1500, 'Call', 4), [71750, 72250, 72500, 73500, 74000]);
  // K0=65000 пут: 63500 есть. K0=64750: 63250 нет -> 63000.
  assert.deepEqual(wingCandidates(STRIKES, 64750, 1500, 'Put', 2), [63000, 62500, 62000]);
  for (const k of wingCandidates(STRIKES, 64750, 1500, 'Put', 4)) assert.ok(k <= 64750 - 1500);
  for (const k of wingCandidates(STRIKES, 70000, 1500, 'Call', 4)) assert.ok(k >= 70000 + 1500);
});

test('кандидаты на крыло: край сетки страйков', () => {
  assert.deepEqual(wingCandidates(STRIKES, 76000, 1500, 'Call', 4), []);
  assert.deepEqual(wingCandidates(STRIKES, 75000, 1500, 'Call', 4), [77000]);
  assert.deepEqual(wingCandidates(STRIKES, 57000, 1500, 'Put', 4), []);
  assert.deepEqual(wingCandidates(STRIKES, 65250, 1500, 'Call', 0), [66750]);
});

test('покупаемость крыла и выбор по котировкам', () => {
  assert.equal(isWingBuyable(q(20, 30), 30), true);
  assert.equal(isWingBuyable(q(20, 35), 30), false);
  assert.equal(isWingBuyable(q(20, 0), 30), false); // ask отсутствует
  assert.equal(isWingBuyable(q(20, 25, 1, 0), 30), false); // нет объёма
  assert.equal(isWingBuyable(undefined, 30), false);

  const cands = [66750, 67000, 67250, 67500, 67750];
  const quotes = new Map<number, Quote>([
    [66750, q(100, 105)],
    [67000, q(65, 70)],
    [67250, q(0, 0)],
    [67500, q(20, 25)],
    [67750, q(10, 15)],
  ]);
  assert.equal(pickWing(cands, quotes, 30), 67500);
  assert.equal(pickWing(cands, quotes, 10), null);
  assert.equal(pickWing(cands.slice(0, 3), quotes, 30), null); // дальше 2 шагов не смотрим
  assert.equal(pickWing([], quotes, 30), null);
});

test('наличие bid', () => {
  assert.equal(hasBid(q(5, 10)), true);
  assert.equal(hasBid(q(0, 10)), false);
  assert.equal(hasBid(q(5, 10, 0)), false);
  assert.equal(hasBid(undefined), false);
});

test('решение о пропуске', () => {
  const expiryMs = expiryMsForDay('2026-11-16');
  const base = {
    nowMs: entryMsForDay('2026-11-16', 345),
    expiryMs,
    minMinutesToExpiry: 75,
    alreadyHandledToday: false,
  };
  assert.equal(skipReason(base), null);
  assert.match(skipReason({ ...base, alreadyHandledToday: true })!, /уже/);
  // 06:45 — ровно 75 минут: можно; 06:45:01 — уже нельзя.
  assert.equal(skipReason({ ...base, nowMs: expiryMs - 75 * 60_000 }), null);
  assert.match(skipReason({ ...base, nowMs: expiryMs - 75 * 60_000 + 1000 })!, /до экспирации/);
  assert.match(skipReason({ ...base, nowMs: expiryMs + 1 })!, /до экспирации/);
  assert.match(skipReason({ ...base, openPositions: 1, openOrders: 0 })!, /позиции/);
  assert.match(skipReason({ ...base, openPositions: 0, openOrders: 2 })!, /ордера/);
  assert.match(skipReason({ ...base, atmFound: false })!, /нет торгуемых/);
  assert.match(skipReason({ ...base, qtyProblem: 'объём 0.005 меньше минимального 0.01' })!, /фильтр/);
  const full = {
    ...base,
    openPositions: 0,
    openOrders: 0,
    atmFound: true,
    qtyProblem: null,
    atmCallHasBid: true,
    atmPutHasBid: true,
    callWingStrike: 66750,
    putWingStrike: 63500,
  };
  assert.equal(skipReason(full), null);
  assert.match(skipReason({ ...full, atmCallHasBid: false })!, /bid у продаваемого колла/);
  assert.match(skipReason({ ...full, atmPutHasBid: false })!, /bid у продаваемого пута/);
  assert.match(skipReason({ ...full, callWingStrike: null })!, /колл-крыла/);
  assert.match(skipReason({ ...full, putWingStrike: null })!, /пут-крыла/);
});

test('sellableQty: продать можно не больше, чем покрыто крылом', () => {
  assert.equal(sellableQty(0.01, 0, 0.01, 0, 0.01), 0.01);
  assert.equal(sellableQty(0.01, 0, 0, 0, 0.01), 0); // крыла нет — продавать нельзя
  assert.equal(sellableQty(0.01, 0, 0.01, 0.01, 0.01), 0); // уже продано на бирже (например, «потерянный» ордер исполнился)
  assert.equal(sellableQty(0.01, 0.01, 0.01, 0.01, 0.01), 0);
  assert.equal(sellableQty(0.03, 0.01, 0.02, 0.01, 0.01), 0.01); // покрытие меньше цели
  assert.equal(sellableQty(0.03, 0.01, 0.03, 0.01, 0.01), 0.02);
  assert.equal(sellableQty(0.01, 0, 0.01, 0.02, 0.01), 0); // никогда не отрицательное
});

const fill = (symbol: string, side: 'Buy' | 'Sell', avgPrice: number, filledQty = 0.01, fee = 0.02): Fill => {
  const [, , strike, t] = symbol.split('-');
  return { symbol, type: t === 'C' ? 'Call' : 'Put', strike: Number(strike), side, filledQty, avgPrice, fee };
};

// Полный iron fly: K0=65250, крылья 66750 / 63750... возьмём симметричные 66750 и 63750 для ясности.
const FLY: Fill[] = [
  fill('BTC-16NOV26-66750-C-USDT', 'Buy', 20),
  fill('BTC-16NOV26-63750-P-USDT', 'Buy', 25),
  fill('BTC-16NOV26-65250-C-USDT', 'Sell', 300),
  fill('BTC-16NOV26-65250-P-USDT', 'Sell', 280),
];

test('премии и ноги', () => {
  const p = premiums(FLY);
  near(p.sold, 5.8);
  near(p.bought, 0.45);
  near(p.netCredit, 5.35);
  near(p.fees, 0.08);
  const legs = legsFromFills(FLY);
  assert.equal(legs.length, 4);
  assert.equal(legs.find((l) => l.strike === 66750)!.qty, 0.01);
  assert.equal(legs.find((l) => l.symbol.endsWith('65250-C-USDT'))!.qty, -0.01);
  // Частичные исполнения одной ноги складываются, нулевые отбрасываются.
  const partial = legsFromFills([
    fill('BTC-16NOV26-65250-C-USDT', 'Sell', 300, 0.01),
    fill('BTC-16NOV26-65250-C-USDT', 'Sell', 295, 0.02),
    fill('BTC-16NOV26-65250-P-USDT', 'Sell', 295, 0),
  ]);
  assert.equal(partial.length, 1);
  near(partial[0]!.qty, -0.03);
});

test('закрытие крыльев: только если нет ни одной проданной ноги', () => {
  assert.equal(shouldCloseWings(legsFromFills(FLY.slice(0, 1))), true); // одиночное крыло
  assert.equal(shouldCloseWings(legsFromFills(FLY.slice(0, 2))), true); // оба крыла, продаж нет
  assert.equal(shouldCloseWings(legsFromFills(FLY.slice(0, 3))), false); // продана одна нога — крылья её покрывают
  assert.equal(shouldCloseWings(legsFromFills(FLY)), false); // полный iron fly
  assert.equal(shouldCloseWings([]), false); // позиции нет
  // Крыло куплено и закрыто по рынку — закрывать больше нечего, итог дня = потеря на спреде и комиссии.
  const roundTrip = [fill('BTC-16NOV26-66750-C-USDT', 'Buy', 20), fill('BTC-16NOV26-66750-C-USDT', 'Sell', 15)];
  assert.equal(shouldCloseWings(legsFromFills(roundTrip)), false);
  const r = dayResult(roundTrip, 0, 0);
  assert.deepEqual(r.payouts, []);
  near(r.pnl, -0.05 - 0.04);
});

test('максимальный убыток: полный iron fly', () => {
  const p = premiums(FLY);
  // ширина 1500 * 0.01 = 15; кредит 5.35; комиссии 0.08 -> 15 - 5.35 + 0.08 = 9.73
  near(maxLoss(legsFromFills(FLY), p.netCredit - p.fees), 9.73);
});

test('максимальный убыток: несимметричные крылья — берётся более широкая сторона', () => {
  const fills = [
    fill('BTC-16NOV26-67000-C-USDT', 'Buy', 20), // ширина 1750
    fill('BTC-16NOV26-63750-P-USDT', 'Buy', 25), // ширина 1500
    fill('BTC-16NOV26-65250-C-USDT', 'Sell', 300),
    fill('BTC-16NOV26-65250-P-USDT', 'Sell', 280),
  ];
  const p = premiums(fills);
  near(maxLoss(legsFromFills(fills), p.netCredit - p.fees), 17.5 - 5.35 + 0.08);
});

test('максимальный убыток: неполные позиции', () => {
  // Одиночное крыло: убыток = цена крыла + комиссия.
  const lone = [fill('BTC-16NOV26-66750-C-USDT', 'Buy', 20)];
  near(maxLoss(legsFromFills(lone), premiums(lone).netCredit - premiums(lone).fees), 0.2 + 0.02);
  // Оба крыла, ничего не продано.
  const wings = FLY.slice(0, 2);
  near(maxLoss(legsFromFills(wings), premiums(wings).netCredit - premiums(wings).fees), 0.45 + 0.04);
  // Продан только колл (пут не исполнился): колл-спред + купленный пут.
  const oneSide = FLY.slice(0, 3);
  const p = premiums(oneSide);
  near(maxLoss(legsFromFills(oneSide), p.netCredit - p.fees), 15 - (3 - 0.45) + 0.06);
  // Пустая позиция.
  assert.equal(maxLoss([], 0), 0);
});

test('максимальный убыток: непокрытый проданный колл — бесконечность', () => {
  const naked = [fill('BTC-16NOV26-65250-C-USDT', 'Sell', 300)];
  assert.equal(maxLoss(legsFromFills(naked), 3), Infinity);
  // Непокрытый пут ограничен страйком, но огромен.
  const nakedPut = [fill('BTC-16NOV26-65250-P-USDT', 'Sell', 280)];
  near(maxLoss(legsFromFills(nakedPut), 2.8), 652.5 - 2.8);
});

test('итог дня: поставка внутри, на крыльях и за крыльями', () => {
  // Ровно в K0: все ноги без выплат.
  let r = dayResult(FLY, 65250, 0);
  near(r.payoutTotal, 0);
  near(r.pnl, 5.35 - 0.08);
  // Выше K0 на 500: проданный колл платит 5.
  r = dayResult(FLY, 65750, 0.1);
  near(r.payoutTotal, -5);
  near(r.pnl, 5.35 - 0.08 - 5 - 0.1);
  assert.equal(r.payouts.length, 4);
  near(r.payouts.find((x) => x.symbol.endsWith('65250-C-USDT'))!.payout, -5);
  near(r.payouts.find((x) => x.symbol.endsWith('65250-P-USDT'))!.payout, 0);
  // Далеко за колл-крылом: убыток равен максимальному.
  r = dayResult(FLY, 80000, 0);
  near(r.payoutTotal, -15);
  near(-r.pnl, 9.73);
  // Далеко ниже пут-крыла.
  r = dayResult(FLY, 50000, 0);
  near(r.payoutTotal, -15);
  // Убыток никогда не превышает maxLoss ни при какой цене.
  const p = premiums(FLY);
  const ml = maxLoss(legsFromFills(FLY), p.netCredit - p.fees);
  for (let s = 40000; s <= 90000; s += 125) assert.ok(-dayResult(FLY, s, 0).pnl <= ml + 1e-9);
});

test('итог дня: одиночное крыло и день без сделок', () => {
  const lone = [fill('BTC-16NOV26-66750-C-USDT', 'Buy', 20)];
  near(dayResult(lone, 65000, 0).pnl, -0.22);
  near(dayResult(lone, 67750, 0).pnl, 10 - 0.22);
  const none = dayResult([], 65000, 0);
  assert.equal(none.pnl, 0);
  assert.deepEqual(none.payouts, []);
});

const RATES: FeeRates = { tradeRate: 0.0003, tradeCap: TRADE_FEE_CAP, deliveryRate: 0.00015, deliveryCap: DELIVERY_FEE_CAP };

test('оценка комиссий: торговая с пределом 7% цены, поставка только по исполненным ногам', () => {
  // Пример из справки Bybit (maker 0.02%): min(0.02% × 42000, 7% × 3000) × 0.3 = 2.52; при цене 30 — предел: 0.63.
  const maker = { ...RATES, tradeRate: 0.0002 };
  near(estTradeFee(3000, 42000, 0.3, maker), 2.52, 1e-9);
  near(estTradeFee(30, 42000, 0.3, maker), 0.63, 1e-9);
  // Дешёвое крыло: 7% × 45 = 3.15 < 0.03% × 92000 = 27.6.
  near(estTradeFee(45, 92000, 0.01, RATES), 0.0315);
  near(estTradeFee(410, 92000, 0.01, RATES), 0.276);
  const legs = legsFromFills(shadowFills(
    [{ symbol: 'C94000', type: 'Call', strike: 94000, price: 45 }, { symbol: 'P91000', type: 'Put', strike: 91000, price: 38 }],
    [{ symbol: 'C92500', type: 'Call', strike: 92500, price: 410 }, { symbol: 'P92500', type: 'Put', strike: 92500, price: 560 }],
    0.01, 92000, RATES,
  ));
  // Поставка 92900: исполнен только проданный колл K0 (внутр. 400): min(0.015% × 92900, 12.5% × 400) × 0.01.
  near(estDeliveryFee(legs, 92900, RATES), Math.min(0.00015 * 92900, 50) * 0.01);
  // Почти у денег — предел 12.5% внутренней стоимости: min(13.94, 12.5% × 10) × 0.01.
  near(estDeliveryFee(legs, 92510, RATES), 1.25 * 0.01);
  near(estDeliveryFee(legs, 92500, RATES), 0);
});

test('тень: условный iron fly из снимка — крылья по ask, K0 по bid, итог через dayResult', () => {
  const fills = shadowFills(
    [{ symbol: 'C94000', type: 'Call', strike: 94000, price: 45 }, { symbol: 'P91000', type: 'Put', strike: 91000, price: 38 }],
    [{ symbol: 'C92500', type: 'Call', strike: 92500, price: 410 }, { symbol: 'P92500', type: 'Put', strike: 92500, price: 560 }],
    0.01, 92000, RATES,
  );
  assert.equal(fills.length, 4);
  assert.deepEqual(fills.map((f) => f.side), ['Buy', 'Buy', 'Sell', 'Sell']);
  const p = premiums(fills);
  near(p.netCredit, 8.87);
  near(p.fees, 0.0315 + 0.0266 + 0.276 + 0.276);
  const legs = legsFromFills(fills);
  near(maxLoss(legs, p.netCredit - p.fees), 15 - 8.87 + p.fees);
  const r = dayResult(fills, 92900, estDeliveryFee(legs, 92900, RATES));
  near(r.payoutTotal, -4);
  near(r.pnl, 8.87 - p.fees - 4 - 0.00015 * 92900 * 0.01);
});
