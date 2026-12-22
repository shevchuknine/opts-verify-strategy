// Оркестрация: расписание, вход, расчёт. Вся арифметика стратегии — в logic.ts.
//
// Инвариант безопасности: опцион K0 продаётся только в объёме, который в этот момент
// покрыт купленным крылом той же стороны. Объём каждой продажи вычисляется из фактических
// позиций на бирже (sellableQty), а не из собственных записей бота.

import { randomBytes } from 'node:crypto';
import { Bybit, isTerminal, type Instrument, type OrderInfo, type OrderRequest, type Position, type Ticker, type Wallet } from './bybit.ts';
import { publicParams, type Config } from './config.ts';
import { errText, log } from './log.ts';
import {
  checkQty,
  depthOf,
  dayResult,
  entryMsForDay,
  expiryMsForDay,
  fmtStep,
  hasBid,
  isWingBuyable,
  legsFromFills,
  maxLoss,
  nextDay,
  premiums,
  qtyForCapital,
  r2,
  selectAtmStrike,
  sellableQty,
  shouldCloseWings,
  sizeByDepth,
  skipReason,
  usableLevels,
  utcDay,
  walkBook,
  wingStrike,
  type BookLevel,
  type OptType,
  type Side,
} from './logic.ts';
import { newDayRecord, type DayRecord, type OrderReport, type StateStore } from './state.ts';

const EPS = 1e-9;
const SETTLE_DELAY_MS = 60_000; // начинаем опрашивать расчёт через минуту после 08:00
const SETTLE_RETRY_MS = 60_000;
const CLOSE_RETRY_MS = 60_000; // пауза между попытками закрыть крылья несостоявшейся сделки
const DELIVERY_RECORD_GRACE_MS = 30 * 60_000; // сколько ждать записей о поставке, прежде чем считать без них
const MAX_SLEEP_CHUNK_MS = 30 * 60_000;
const WAIT_LOG_MIN_MS = 5 * 60_000; // «Жду до …» в INFO — только для пауз длиннее; короткие — DEBUG
const ERROR_REPEAT_LOG_MS = 30 * 60_000; // одинаковая ошибка цикла повторно в INFO не чаще

/** Вход остановлен: дальнейшие ордера в этот день не отправляются. */
class EntryHalt extends Error {}

const iso = (ms: number) => new Date(ms).toISOString();

function marginOf(w: Wallet) {
  return {
    initialMargin: r2(w.totalInitialMargin),
    maintenanceMargin: r2(w.totalMaintenanceMargin),
    imRate: w.accountIMRate,
    mmRate: w.accountMMRate,
    equity: r2(w.totalEquity),
    availableBalance: r2(w.totalAvailableBalance),
  };
}

/** Ордер одной короткой строкой; полный отчёт — в DEBUG и в DAY_SUMMARY. */
function orderLine(r: OrderReport): string {
  const px = r.orderType === 'Market' ? `Market (bid ${r.limitPrice})` : `@${r.limitPrice}`;
  const fill = r.filledQty > 0 ? `${r.filledQty} @${r2(r.avgPrice)}` : '0';
  const parts = [`ОРДЕР ${r.tag} ${r.side} ${r.symbol} ${r.qty} ${px} → ${r.status} ${fill}`];
  parts.push(`fee ${r2(r.fee)}${r.feeCurrency ? ' ' + r.feeCurrency : ''}`);
  if (r.ackMs !== null) parts.push(`ack ${r.ackMs} мс`);
  if (r.fillMs !== null) parts.push(`fill ${r.fillMs} мс`);
  if (r.simulated) parts.push('(sim)');
  else {
    parts.push(r.orderLinkId);
    if (r.note) parts.push(r.note);
  }
  return parts.join(', ');
}

function marginLine(m: ReturnType<typeof marginOf> | null): string {
  return m ? `IM ${m.initialMargin}, MM ${m.maintenanceMargin}, equity ${m.equity}` : 'н/д';
}

function quoteOf(t: Ticker | undefined) {
  if (!t) return null;
  return {
    symbol: t.symbol,
    bid: t.bid,
    bidSize: t.bidSize,
    ask: t.ask,
    askSize: t.askSize,
    bidIv: t.bidIv,
    askIv: t.askIv,
    markPrice: r2(t.markPrice),
    markIv: t.markIv,
  };
}

export class Bot {
  /** Позиции, «открытые» в DRY_RUN (qty со знаком) — чтобы проверка покрытия работала так же, как в бою. */
  private simPos = new Map<string, number>();
  private entryInProgress = false;
  /** Ключи сообщений, уже выведенных в INFO (повторы ожиданий раз в минуту уходят в DEBUG). */
  private said = new Set<string>();
  /** Последняя выведенная ошибка по ключу: повтор той же ошибки — не чаще ERROR_REPEAT_LOG_MS. */
  private lastErrors = new Map<string, { msg: string; at: number; repeats: number }>();

  constructor(
    private readonly cfg: Config,
    private readonly api: Bybit,
    private readonly store: StateStore,
    private readonly stop: AbortSignal,
  ) {}

  get busy(): boolean {
    return this.entryInProgress;
  }

  /** Первый раз по ключу — на указанном уровне, повторы — DEBUG. */
  private once(key: string, level: 'info' | 'warn', msg: string, data?: unknown): void {
    if (this.said.has(key)) return log.debug(msg, data);
    this.said.add(key);
    log[level](msg, data);
  }

  /** ERROR с подавлением одинаковых повторов: та же ошибка снова — не чаще раза в 30 мин, с числом пропущенных. */
  private throttledError(key: string, msg: string): void {
    const now = Date.now();
    const last = this.lastErrors.get(key);
    if (last && last.msg === msg && now - last.at < ERROR_REPEAT_LOG_MS) {
      last.repeats++;
      log.debug(msg);
      return;
    }
    const tail = last && last.msg === msg && last.repeats ? ` (за последние 30 мин повторилась ещё ${last.repeats} раз)` : '';
    log.error(msg + tail);
    this.lastErrors.set(key, { msg, at: now, repeats: 0 });
  }

  private logOrder(rep: OrderReport): void {
    log.info(orderLine(rep));
    log.debug('ОРДЕР (полностью)', rep);
  }

  // ====================== старт ======================

  async start(): Promise<void> {
    const offset = await this.api.syncTime();
    log.info(this.cfg.dryRun ? 'СТАРТ. Режим: DRY_RUN — ордера НЕ отправляются' : 'СТАРТ. Режим: БОЕВОЙ — ордера отправляются на реальный счёт');
    log.info('Параметры', publicParams(this.cfg));    log.info('Часы', { localMinusExchangeMs: -offset });
    const w = await this.api.getWallet();
    log.info('Баланс счёта (UNIFIED), $', {
      totalEquity: r2(w.totalEquity),
      totalWalletBalance: r2(w.totalWalletBalance),
      totalAvailableBalance: r2(w.totalAvailableBalance),
      totalInitialMargin: r2(w.totalInitialMargin),
      totalMaintenanceMargin: r2(w.totalMaintenanceMargin),
      coins: w.coins.filter((c) => c.equity !== 0 || c.walletBalance !== 0),
    });
    const s = this.store.state;
    log.info('Состояние', {
      file: this.cfg.dryRunNow ? '(в памяти)' : this.cfg.stateFile,
      daysRecorded: Object.keys(s.days).length,
      daysSettled: s.daysSettled,
      cumulativePnl: r2(s.cumulativePnl),
    });
    await this.reconcile();
  }

  /** Сверка файла состояния с фактическими позициями на бирже. */
  private async reconcile(): Promise<void> {
    const now = this.api.now();
    // Вход, прерванный перезапуском: выясняем судьбу ордеров, повторно в этот день не входим.
    for (const rec of Object.values(this.store.state.days)) {
      if (rec.phase !== 'entering') continue;
      log.warn(`Сверка: вход ${rec.day} был прерван перезапуском — повторного входа в этот день не будет`);
      await this.resolvePending(rec).catch((e) => this.fail(rec, `не удалось уточнить ордера: ${errText(e)}`));
      rec.notes.push('вход прерван перезапуском процесса');
      this.finishEntryPhase(rec, 'вход прерван перезапуском, исполненных ордеров нет');
      if ((rec.phase as string) === 'skipped') this.emitSummary(rec);
    }

    const positions = await this.api.getBtcOptionPositions();
    const orders = await this.api.getBtcOptionOpenOrders();
    const actual = new Map(positions.map((p) => [p.symbol, p.side === 'Sell' ? -p.size : p.size]));
    const expected = new Map<string, number>();
    for (const rec of Object.values(this.store.state.days)) {
      if (rec.phase !== 'open' || rec.dryRun || rec.expiryMs <= now) continue;
      for (const l of legsFromFills(rec.orders)) expected.set(l.symbol, (expected.get(l.symbol) ?? 0) + l.qty);
    }
    const diffs: string[] = [];
    for (const sym of new Set([...actual.keys(), ...expected.keys()])) {
      const a = actual.get(sym) ?? 0;
      const e = expected.get(sym) ?? 0;
      if (Math.abs(a - e) > EPS) diffs.push(`${sym}: в файле ${e}, на бирже ${a}`);
    }
    const view = {
      positions: positions.map((p) => ({ symbol: p.symbol, side: p.side, size: p.size, avgPrice: p.avgPrice })),
      openOrders: orders.map((o) => ({ symbol: o.symbol, side: o.side, qty: o.qty, price: o.price, status: o.orderStatus })),
    };
    if (diffs.length) {
      log.error('Сверка: позиции на бирже НЕ совпадают с файлом состояния', { diffs, ...view });
      log.warn('Пока на счёте есть посторонние опционные позиции или ордера по BTC, бот не войдёт в новую сделку');
    } else {
      log.info('Сверка: позиции на бирже совпадают с файлом состояния', view);
    }
  }

  // ====================== основной цикл ======================

  async runLoop(): Promise<void> {
    while (!this.stop.aborted) {
      try {
        await this.api.syncTime();
        const wake = await this.tick();
        await this.sleepUntil(wake.at, wake.why);
      } catch (e) {
        this.throttledError('loop', `Ошибка цикла, повтор через 30 с: ${errText(e)}`);
        await this.sleep(30_000);
      }
    }
  }

  /** Один шаг: расчёты, которым пришло время; вход, если пора. Возвращает, когда проснуться. */
  private async tick(): Promise<{ at: number; why: string }> {
    const days = this.store.state.days;
    let now = this.api.now();
    const wakes: { at: number; why: string }[] = [];

    for (const rec of Object.values(days)) {
      if (rec.phase !== 'open') continue;
      const due = rec.expiryMs + SETTLE_DELAY_MS;
      // Сделка не состоялась, крылья ещё не закрыты: попытка раз в минуту, пока не наступила экспирация.
      if (rec.closeWings && now < rec.expiryMs) {
        let closed = false;
        try {
          closed = await this.tryCloseWings(rec);
        } catch (e) {
          this.throttledError(`close:${rec.day}`, `Закрытие крыльев ${rec.day}: ошибка: ${errText(e)}`);
        }
        now = this.api.now();
        if (!closed) {
          wakes.push({ at: Math.min(now + CLOSE_RETRY_MS, due), why: `повторная попытка закрыть крылья ${rec.day}` });
          continue;
        }
      }
      // Позиции не осталось (крылья закрыты) — ждать экспирации незачем, считаем итог сразу.
      const flat = !legsFromFills(rec.orders).length && !this.unresolved(rec);
      if (now < due && !flat) {
        wakes.push({ at: due, why: `расчёт позиции ${rec.day}` });
        continue;
      }
      let done = false;
      try {
        done = await this.settle(rec);
      } catch (e) {
        this.throttledError(`settle:${rec.day}`, `Расчёт ${rec.day}: ошибка: ${errText(e)}`);
      }
      now = this.api.now();
      if (!done) wakes.push({ at: now + SETTLE_RETRY_MS, why: `повторный запрос расчёта ${rec.day}` });
    }

    const today = utcDay(now);
    const entryAt = entryMsForDay(today, this.cfg.entryMinutes);
    if (!days[today] && now >= entryAt) {
      if (this.stop.aborted) return { at: now, why: 'остановка' };
      await this.runEntry(today, expiryMsForDay(today), true);
      return { at: this.api.now(), why: 'после попытки входа' };
    }
    if (!days[today]) wakes.push({ at: entryAt, why: `вход ${today} в ${this.cfg.entryTimeUtc} UTC` });
    else {
      const tomorrow = nextDay(today);
      wakes.push({ at: entryMsForDay(tomorrow, this.cfg.entryMinutes), why: `вход ${tomorrow} в ${this.cfg.entryTimeUtc} UTC` });
    }
    return wakes.reduce((a, b) => (b.at < a.at ? b : a));
  }

  /** Разовый проход входа прямо сейчас (только DRY_RUN): ближайшая экспирация, состояние в памяти. */
  async runOnceNow(): Promise<void> {
    const now = this.api.now();
    const all = await this.api.getBtcOptionInstruments();
    const future = all.filter((i) => i.status === 'Trading' && i.deliveryTime > now).map((i) => i.deliveryTime);
    if (!future.length) throw new Error('Нет торгуемых опционов BTC');
    const expiryMs = Math.min(...future);
    log.warn('DRY_RUN_NOW: разовый проход входа вне расписания, по ближайшей экспирации', { expiry: iso(expiryMs) });
    await this.runEntry(utcDay(expiryMs), expiryMs, false);
    const rec = this.store.state.days[utcDay(expiryMs)];
    if (rec?.phase === 'open') {
      if (!legsFromFills(rec.orders).length) {
        await this.settle(rec); // крылья закрыты — позиции нет, итог считается сразу
        return;
      }
      log.info(
        rec.closeWings
          ? 'DRY_RUN_NOW: проход завершён; в обычном режиме бот повторял бы закрытие крыльев раз в минуту до экспирации'
          : 'DRY_RUN_NOW: проход входа завершён; расчёт в этом режиме не выполняется',
      );
      this.emitSummary(rec);
    }
  }

  // ====================== вход ======================

  private async runEntry(day: string, expiryMs: number, scheduled: boolean): Promise<void> {
    this.entryInProgress = true;
    try {
      await this.doEntry(day, expiryMs, scheduled);
    } finally {
      this.entryInProgress = false;
    }
  }

  private skip(rec: DayRecord, reason: string): void {
    rec.phase = 'skipped';
    rec.skipReason = reason;
    rec.dayPnl = 0;
    this.store.state.days[rec.day] = rec;
    this.store.save();
    log.warn(`ПРОПУСК ДНЯ ${rec.day}: ${reason}`);
    this.emitSummary(rec);
  }

  private fail(rec: DayRecord, msg: string): void {
    rec.errors.push(msg);
    log.error(`${rec.day}: ${msg}`);
  }

  private async doEntry(day: string, expiryMs: number, scheduled: boolean): Promise<void> {
    const { cfg, api } = this;
    const rec = newDayRecord(day, cfg.dryRun, expiryMs);
    const time = { expiryMs, minMinutesToExpiry: cfg.minMinutesToExpiry, alreadyHandledToday: false };
    log.info(`ВХОД ${day}: начало проверки`, { expiry: iso(expiryMs), scheduled });

    // До первой записи rec в состояние любые исключения (ошибки чтения) уходят в цикл,
    // и проверка повторится — ордеров к этому моменту ещё нет.
    let reason = skipReason({ ...time, nowMs: api.now() });
    if (reason) return this.skip(rec, reason);

    // 1. Счёт должен быть чистым по опционам BTC.
    const positions = await api.getBtcOptionPositions();
    const openOrders = await api.getBtcOptionOpenOrders();
    reason = skipReason({ ...time, nowMs: api.now(), openPositions: positions.length, openOrders: openOrders.length });
    if (reason) {
      log.warn('Найдены позиции/ордера', {
        positions: positions.map((p) => `${p.symbol} ${p.side} ${p.size}`),
        openOrders: openOrders.map((o) => `${o.symbol} ${o.side} ${o.qty}@${o.price}`),
      });
      return this.skip(rec, reason);
    }

    // 2. Инструменты сегодняшней экспирации и котировки.
    const instruments = (await api.getBtcOptionInstruments()).filter(
      (i) => i.deliveryTime === expiryMs && i.status === 'Trading',
    );
    const bySymbol = new Map(instruments.map((i) => [i.symbol, i]));
    const inst = (type: OptType, strike: number) => instruments.find((i) => i.type === type && i.strike === strike);
    const callStrikes = instruments.filter((i) => i.type === 'Call').map((i) => i.strike);
    const putStrikes = instruments.filter((i) => i.type === 'Put').map((i) => i.strike);
    const bothStrikes = callStrikes.filter((k) => putStrikes.includes(k));
    const expCode = instruments[0]?.expCode;
    const tickers = expCode ? await api.getTickers(expCode) : new Map<string, Ticker>();
    const underlying = [...tickers.values()].find((t) => bySymbol.has(t.symbol) && t.underlyingPrice > 0)?.underlyingPrice ?? 0;
    const k0 = selectAtmStrike(bothStrikes, underlying);
    const atmCall = k0 === null ? undefined : inst('Call', k0);
    const atmPut = k0 === null ? undefined : inst('Put', k0);
    if (k0 === null || !atmCall || !atmPut) {
      return this.skip(rec, skipReason({ ...time, nowMs: api.now(), atmFound: false })!);
    }

    const tick = (type: OptType, k: number | null) => (k === null ? undefined : tickers.get(inst(type, k)?.symbol ?? ''));
    const callWingCand = wingStrike(callStrikes, k0, cfg.wingDistance, 'Call');
    const putWingCand = wingStrike(putStrikes, k0, cfg.wingDistance, 'Put');
    const callWingK = isWingBuyable(tick('Call', callWingCand)) ? callWingCand : null;
    const putWingK = isWingBuyable(tick('Put', putWingCand)) ? putWingCand : null;
    const tAtmCall = tickers.get(atmCall.symbol);
    const tAtmPut = tickers.get(atmPut.symbol);

    rec.snapshot = {
      time: iso(api.now()),
      minutesToExpiry: r2((expiryMs - api.now()) / 60_000),
      underlyingPrice: underlying,
      indexPrice: tAtmCall?.indexPrice ?? null,
      k0,
      callWingStrike: callWingK,
      putWingStrike: putWingK,
      atmCall: quoteOf(tAtmCall),
      atmPut: quoteOf(tAtmPut),
      callWing: quoteOf(tick('Call', callWingCand)),
      putWing: quoteOf(tick('Put', putWingCand)),
      atmIv: {
        callMarkIv: tAtmCall?.markIv ?? null,
        putMarkIv: tAtmPut?.markIv ?? null,
        callBidIv: tAtmCall?.bidIv ?? null,
        callAskIv: tAtmCall?.askIv ?? null,
        putBidIv: tAtmPut?.bidIv ?? null,
        putAskIv: tAtmPut?.askIv ?? null,
      },
      filters: { tickSize: atmCall.tickSize, minOrderQty: atmCall.minOrderQty, qtyStep: atmCall.qtyStep, settleCoin: atmCall.settleCoin },
    };
    const ba = (t: Ticker | undefined) => (t ? `${t.bid}/${t.ask}` : 'нет');
    const wingAsk = (type: OptType, k: number | null) => {
      const t = tick(type, k);
      return k === null ? 'нет страйка' : `${k} ask ${t?.ask || 'нет'} x${t?.askSize ?? 0}`;
    };
    log.info(
      `Рынок: underlying ${r2(underlying)}, K0 ${k0} (C ${ba(tAtmCall)}, P ${ba(tAtmPut)}), ` +
        `крылья C ${wingAsk('Call', callWingCand)}, P ${wingAsk('Put', putWingCand)}, до экспирации ${rec.snapshot.minutesToExpiry} мин`,
    );
    log.debug('Перед входом: рынок и выбранные страйки', rec.snapshot);

    reason = skipReason({
      ...time,
      nowMs: api.now(),
      atmFound: true,
      atmCallHasBid: hasBid(tAtmCall),
      atmPutHasBid: hasBid(tAtmPut),
      callWingStrike: callWingK,
      putWingStrike: putWingK,
    });
    if (reason) return this.skip(rec, reason);

    // 3. Маржа до входа и размер позиции. Стакан читаем последним, чтобы он был как можно свежее к первому ордеру.
    const marginBefore = marginOf(await api.getWallet());
    log.debug('Маржа счёта до входа, $', marginBefore);
    const callWingInst = inst('Call', callWingK!)!;
    const putWingInst = inst('Put', putWingK!)!;
    const size = await this.planSize(rec, marginBefore.availableBalance, [
      { name: 'колл-крыло', inst: callWingInst, side: 'Buy' },
      { name: 'пут-крыло', inst: putWingInst, side: 'Buy' },
      { name: 'ATM-колл', inst: atmCall, side: 'Sell' },
      { name: 'ATM-пут', inst: atmPut, side: 'Sell' },
    ]);
    if (size.problem !== null) return this.skip(rec, size.problem);
    const qty = size.qty;

    // С этого места день считается использованным: запись в файл ДО первого ордера.
    if (scheduled && this.store.state.days[day]) return; // на случай гонки — второй раз не входим
    this.store.state.days[day] = rec;
    this.store.save();

    const qtyStep = Number(atmCall.qtyStep);
    let sellsComplete = false;
    try {
      // 4a. Крылья. Недобор не отменяет сделку, а уменьшает её: пут-крыло берём не больше купленного колл-крыла,
      // K0 продаём не больше меньшего из крыльев. Излишек возможен только у колла и остаётся до расчёта:
      // купленный опцион риска не добавляет.
      const callFilled = await this.buyWing(rec, callWingInst, qty);
      const putFilled = callFilled > 0 ? await this.buyWing(rec, putWingInst, callFilled) : 0;
      const atmQty = Math.min(callFilled, putFilled);

      if (!(atmQty > 0)) {
        rec.skipReason = 'крылья купить не удалось — продаж нет';
        rec.notes.push(
          callFilled > 0
            ? `куплено без пары: ${callWingInst.symbol} x${callFilled} — будет закрыто по рынку`
            : 'ни одно крыло не куплено, позиции нет',
        );
        log.warn(`${day}: ${rec.skipReason}. ${rec.notes.at(-1)}`);
      } else {
        if (atmQty < qty - EPS) {
          const note =
            `крылья куплены не полностью (колл ${callFilled}, пут ${putFilled} из ${qty}): размер сделки снижен до ${atmQty} BTC` +
            (callFilled > atmQty + EPS ? `, лишние ${r2(callFilled - atmQty)} колл-крыла остаются до расчёта` : '');
          rec.notes.push(note);
          log.warn(`${day}: ${note}`);
        }
        // 4b. Продажи K0 — только теперь, когда куплены оба крыла.
        sellsComplete = await this.sellAtm(rec, [
          { type: 'Call', atm: atmCall, wing: callWingInst },
          { type: 'Put', atm: atmPut, wing: putWingInst },
        ], atmQty, qtyStep);
      }
    } catch (e) {
      const msg = e instanceof EntryHalt ? e.message : `непредвиденная ошибка: ${errText(e)}`;
      this.fail(rec, `ВХОД ОСТАНОВЛЕН, новые ордера на вход сегодня не отправляются: ${msg}`);
    }

    // 4c. Сделка не состоялась (нет ни одной проданной ноги), а крылья куплены — закрываем их по рынку.
    // Первая попытка сразу; если не вышло, основной цикл повторяет раз в минуту до экспирации.
    if (shouldCloseWings(legsFromFills(rec.orders))) {
      rec.closeWings = true;
      rec.skipReason ??= 'ни одна продажа K0 не исполнилась — сделки нет';
      this.store.save();
      log.warn(`${day}: ${rec.skipReason}. Закрываю купленные крылья по рынку`);
      await this.tryCloseWings(rec).catch((e) => this.fail(rec, `закрытие крыльев: ${errText(e)}`));
    }

    // 5. Итог входа.
    await this.reportEntry(rec, marginBefore, sellsComplete).catch((e) =>
      this.fail(rec, `не удалось собрать итог входа: ${errText(e)}`),
    );
    this.finishEntryPhase(rec, rec.skipReason ?? 'исполненных ордеров нет');
    if (rec.phase === 'skipped') this.emitSummary(rec);
  }

  /** Читает одну сторону стакана в пределах BOOK_LEVELS_AWAY: ask для покупки, bid для продажи. */
  private async readLevels(symbol: string, side: Side): Promise<BookLevel[]> {
    const { bookLevelsAway } = this.cfg;
    const book = await this.api.getOrderbook(symbol, bookLevelsAway + 1);
    return usableLevels(side === 'Buy' ? book.asks : book.bids, bookLevelsAway);
  }

  /**
   * Размер позиции: максимум (депозит / маржа на лот, либо ORDER_QTY), урезанный до объёма, который
   * помещается в разрешённые уровни стакана по каждой из четырёх ног. Расчёт сохраняется в snapshot.sizing.
   */
  private async planSize(
    rec: DayRecord,
    availableBalance: number,
    legs: { name: string; inst: Instrument; side: Side }[],
  ): Promise<{ qty: number; problem: null } | { problem: string }> {
    const { cfg } = this;
    const step = Number(legs[0]!.inst.qtyStep);
    let maxQty = cfg.qty;
    if (cfg.tradingDeposit !== null && cfg.marginPerLot !== null) {
      maxQty = qtyForCapital(cfg.tradingDeposit, cfg.marginPerLot, step);
      // Депозит больше свободных средств: ATM отклонили бы по марже уже ПОСЛЕ покупки крыльев.
      if (availableBalance < cfg.tradingDeposit) {
        const affordable = qtyForCapital(availableBalance, cfg.marginPerLot, step);
        const msg = `свободно ${availableBalance} $, меньше TRADING_DEPOSIT ${cfg.tradingDeposit} $`;
        if (!(affordable > 0)) return { problem: `${msg}: не хватает на минимальную позицию` };
        if (affordable < maxQty) {
          const note = `${msg}: максимальный размер снижен с ${maxQty} до ${affordable} BTC`;
          rec.notes.push(note);
          log.warn(`${rec.day}: ${note}`);
          maxQty = affordable;
        }
      }
    }
    const problemOf = (q: number) =>
      legs.map(({ inst: i }) => checkQty(q, Number(i.minOrderQty), Number(i.maxOrderQty), Number(i.qtyStep))).find((x) => x) ?? null;
    const maxProblem = problemOf(maxQty);
    if (maxProblem) return { problem: `объём не проходит фильтр инструмента: ${maxProblem}` };

    const books = await Promise.all(
      legs.map(async (l) => {
        const levels = await this.readLevels(l.inst.symbol, l.side);
        return { ...l, levels, depth: depthOf(levels) };
      }),
    );
    const { qty, limitedBy } = sizeByDepth(maxQty, books, step);
    rec.snapshot!.sizing = {
      tradingDeposit: cfg.tradingDeposit,
      marginPerLot: cfg.marginPerLot,
      maxQty,
      levelsAway: cfg.bookLevelsAway,
      qty,
      limitedBy,
      legs: books.map((b) => ({
        symbol: b.inst.symbol,
        side: b.side,
        depth: b.depth,
        levels: b.levels.map((l) => [l.price, l.size]),
        expectedAvgPrice: r2(walkBook(b.levels, qty).avgPrice),
      })),
    };
    log.info(
      `Размер: ${qty} BTC из максимальных ${maxQty}${limitedBy ? ` (ограничивает ${limitedBy})` : ''}; ` +
        `стакан до ${cfg.bookLevelsAway} ур. от лучшей цены: ` +
        books.map((b) => `${b.name} ${b.depth} до цены ${b.levels.at(-1)?.price ?? 'нет'}`).join(', '),
    );
    const problem = problemOf(qty);
    if (problem) return { problem: `в стакане не набрать минимальный объём (${limitedBy}): ${problem}` };
    return { qty, problem: null };
  }

  private unresolved(rec: DayRecord): boolean {
    return rec.orders.some((o) => !o.simulated && !isTerminal(o.status) && o.status !== 'NotPlaced');
  }

  /**
   * Одна попытка закрыть купленные крылья рыночными ордерами reduceOnly.
   * true — закрывать больше нечего (или закрывать нельзя); false — повторить позже.
   * Продаётся не больше, чем фактически куплено на бирже, и только если на счёте нет ни одной
   * проданной опционной позиции и ни одного активного ордера по BTC.
   */
  private async tryCloseWings(rec: DayRecord): Promise<boolean> {
    const { cfg, api } = this;
    const done = (why?: string) => {
      rec.closeWings = false;
      if (why) rec.notes.push(why);
      this.store.save();
      return true;
    };
    await this.resolvePending(rec);
    if (this.unresolved(rec)) {
      this.once(`cw-pending:${rec.day}`, 'warn', `${rec.day}: закрытие крыльев отложено — есть ордера с невыясненным исходом`);
      return false;
    }
    const legs = legsFromFills(rec.orders);
    if (!legs.length) return done('купленные крылья закрыты по рынку');
    if (!shouldCloseWings(legs)) return done('закрытие крыльев отменено: в позиции есть проданная нога, крылья её покрывают');

    let longs = new Map(legs.map((l) => [l.symbol, l.qty]));
    if (!cfg.dryRun) {
      const positions = await api.getBtcOptionPositions();
      const openOrders = await api.getBtcOptionOpenOrders();
      if (positions.some((p) => p.side === 'Sell') || openOrders.length) {
        this.fail(rec, 'закрытие крыльев отменено: на счёте есть проданные опционы или активные ордера по BTC — проверьте счёт вручную');
        return done();
      }
      longs = new Map(positions.filter((p) => p.side === 'Buy').map((p) => [p.symbol, p.size]));
    }

    for (const leg of legs) {
      const qty = Math.min(leg.qty, longs.get(leg.symbol) ?? 0);
      if (!(qty > EPS)) {
        this.fail(rec, `крыло ${leg.symbol}: по записям бота куплено ${leg.qty}, на бирже позиции нет — закрывать нечего`);
        continue;
      }
      const t = await api.getTicker(leg.symbol);
      if (!hasBid(t)) {
        this.once(`cw-nobid:${rec.day}:${leg.symbol}`, 'info', `Закрытие крыла ${leg.symbol}: bid отсутствует, рыночный ордер не отправляю (повторы — раз в минуту до экспирации)`);
        continue;
      }
      try {
        await this.execute(rec, {
          symbol: leg.symbol,
          type: leg.type,
          strike: leg.strike,
          tag: `X${leg.type[0]}${rec.orders.length + 1}`,
          side: 'Sell',
          orderType: 'Market',
          refPrice: t!.bid,
          qtyStr: String(Number(qty.toFixed(8))),
          reduceOnly: true,
        });
      } catch (e) {
        this.fail(rec, `закрытие крыла ${leg.symbol}: ${errText(e)}`);
      }
    }
    const left = legsFromFills(rec.orders);
    if (!left.length) return done('купленные крылья закрыты по рынку');
    this.once(`cw-left:${rec.day}`, 'warn', `${rec.day}: крылья закрыты не полностью, повтор раз в минуту (до экспирации)`, {
      left: left.map((l) => `${l.symbol} x${l.qty}`),
    });
    return false;
  }

  /** После входа: open, если есть что рассчитывать (исполнения или ордера с невыясненным исходом), иначе skipped. */
  private finishEntryPhase(rec: DayRecord, emptyReason: string): void {
    const hasFills = rec.orders.some((o) => o.filledQty > 0);
    if (hasFills || this.unresolved(rec)) rec.phase = 'open';
    else {
      rec.phase = 'skipped';
      rec.skipReason ??= emptyReason;
      rec.dayPnl = 0;
    }
    this.store.save();
  }

  /**
   * Покупка одного крыла на выбранном страйке: свежий стакан, до двух попыток IOC по цене последнего
   * разрешённого уровня ask. Исполнение идёт от лучшей цены. Другой страйк не пробуем.
   * Возвращает фактически купленный объём (0 — ничего).
   */
  private async buyWing(rec: DayRecord, i: Instrument, target: number): Promise<number> {
    const type = i.type;
    let filled = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const levels = await this.readDuringEntry(() => this.readLevels(i.symbol, 'Buy'));
      if (!levels.length) {
        log.info(`Крыло ${i.symbol}: нет ask с объёмом${attempt ? ', 2-я попытка' : ''}`);
        break;
      }
      const remaining = Number((target - filled).toFixed(10));
      const rep = await this.limitIoc(rec, i, `W${type[0]}${attempt + 1}`, 'Buy', levels, remaining);
      filled = Number((filled + rep.filledQty).toFixed(10));
      if (filled >= target - EPS) return filled;
    }
    log.warn(filled > 0 ? `Крыло ${i.symbol} куплено частично: ${filled} из ${target}` : `Крыло ${type}: купить ${i.symbol} не удалось`);
    return filled;
  }

  /** Продажа K0 с обеих сторон: первая попытка и до sellRetries повторов с паузой, каждый раз по свежему стакану. */
  private async sellAtm(
    rec: DayRecord,
    sides: { type: OptType; atm: Instrument; wing: Instrument }[],
    target: number,
    qtyStep: number,
  ): Promise<boolean> {
    const { cfg } = this;
    const sold = new Map<OptType, number>(sides.map((s) => [s.type, 0]));
    const pending = () => sides.filter((s) => sold.get(s.type)! < target - EPS);
    let n = 0;
    for (let attempt = 0; attempt <= cfg.sellRetries && pending().length; attempt++) {
      if (attempt > 0) {
        log.info(`Продажа: повтор ${attempt} из ${cfg.sellRetries} через ${cfg.sellRetryPauseSec} с`);
        await new Promise((r) => setTimeout(r, cfg.sellRetryPauseSec * 1000));
      }
      for (const s of pending()) {
        const already = sold.get(s.type)!;
        // Покрытие — по фактическим позициям: продаём не больше, чем (крыло − уже проданное на бирже).
        const cover = await this.coverage(s.wing.symbol, s.atm.symbol, target);
        const qty = sellableQty(target, already, cover.wingLong, cover.atmShort, qtyStep);
        if (qty <= 0) {
          this.fail(rec, `продажа ${s.atm.symbol} не отправлена: нет покрытия (крыло ${cover.wingLong}, уже продано на бирже ${cover.atmShort}, по записям бота ${already})`);
          if (cover.atmShort >= target - EPS) sold.set(s.type, cover.atmShort);
          continue;
        }
        const levels = await this.readDuringEntry(() => this.readLevels(s.atm.symbol, 'Sell'));
        if (!levels.length) {
          log.warn(`Продажа ${s.atm.symbol}: bid отсутствует, попытка ${attempt + 1} пропущена`);
          continue;
        }
        const rep = await this.limitIoc(rec, s.atm, `S${s.type[0]}${++n}`, 'Sell', levels, qty);
        sold.set(s.type, Number((already + rep.filledQty).toFixed(10)));
      }
    }
    for (const s of pending()) {
      const msg = `продажа ${s.atm.symbol} не исполнена полностью (${sold.get(s.type)} из ${target}) после всех повторов`;
      rec.notes.push(msg);
      log.warn(`${rec.day}: ${msg}`);
    }
    return pending().length === 0;
  }

  /** Чтение в ходе входа: если не удалось даже после повторов — останавливаем вход. */
  private async readDuringEntry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw new EntryHalt(`чтение данных не удалось: ${errText(e)}`);
    }
  }

  private async coverage(wingSymbol: string, atmSymbol: string, target: number): Promise<{ wingLong: number; atmShort: number }> {
    if (this.cfg.dryRun) {
      return {
        wingLong: Math.max(0, this.simPos.get(wingSymbol) ?? 0),
        atmShort: Math.max(0, -(this.simPos.get(atmSymbol) ?? 0)),
      };
    }
    let wingLong = 0;
    let atmShort = 0;
    // Позиция по только что купленному крылу может появиться с задержкой — до 5 попыток.
    for (let i = 0; i < 5; i++) {
      const pos = await this.readDuringEntry(() => this.api.getBtcOptionPositions());
      const find = (sym: string, side: string) => pos.find((p) => p.symbol === sym && p.side === side)?.size ?? 0;
      wingLong = find(wingSymbol, 'Buy');
      atmShort = find(atmSymbol, 'Sell');
      if (wingLong >= target - EPS) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return { wingLong, atmShort };
  }

  // ====================== ордер ======================

  /**
   * Лимитный IOC — все ордера входа. Цена — последний из разрешённых уровней: ордер проходит стакан
   * от лучшей цены и дальше этого уровня не идёт.
   */
  private limitIoc(rec: DayRecord, inst: Instrument, tag: string, side: Side, levels: BookLevel[], qty: number): Promise<OrderReport> {
    const priceStr = fmtStep(levels.at(-1)!.price, inst.tickSize);
    return this.execute(rec, {
      symbol: inst.symbol,
      type: inst.type,
      strike: inst.strike,
      tag,
      side,
      orderType: 'Limit',
      priceStr,
      refPrice: Number(priceStr),
      levels,
      qtyStr: fmtStep(qty, inst.qtyStep),
    });
  }

  /**
   * Отправляет один ордер и возвращает его фактическое исполнение.
   * Limit — IOC по priceStr; Market — без цены (refPrice — bid, увиденный перед отправкой, для справки).
   */
  private async execute(
    rec: DayRecord,
    o: {
      symbol: string;
      type: OptType;
      strike: number;
      tag: string;
      side: Side;
      orderType: 'Limit' | 'Market';
      priceStr?: string;
      refPrice: number;
      /** Увиденные уровни стакана в пределах лимитной цены (нет у рыночного ордера). */
      levels?: BookLevel[];
      qtyStr: string;
      reduceOnly?: boolean;
    },
  ): Promise<OrderReport> {
    const { cfg, api } = this;
    const { tag, side, qtyStr } = o;
    const inst = o;
    const orderLinkId = `ifly-${rec.day.replaceAll('-', '')}-${tag}-${randomBytes(4).toString('hex')}`;
    const sentMs = api.now();
    const rep: OrderReport = {
      tag,
      symbol: inst.symbol,
      type: inst.type,
      strike: inst.strike,
      side,
      orderType: o.orderType,
      limitPrice: o.refPrice,
      ...(o.levels ? { bestPrice: o.levels[0]!.price } : {}),
      qty: Number(qtyStr),
      orderLinkId,
      orderId: null,
      status: 'Pending',
      filledQty: 0,
      avgPrice: 0,
      fee: 0,
      feeCurrency: null,
      sentAt: iso(sentMs),
      ackMs: null,
      fillMs: null,
      simulated: cfg.dryRun,
      note: null,
    };
    const request: OrderRequest = {
      category: 'option',
      symbol: inst.symbol,
      side,
      orderType: o.orderType,
      timeInForce: 'IOC',
      ...(o.priceStr !== undefined ? { price: o.priceStr } : {}),
      qty: qtyStr,
      orderLinkId,
      ...(o.reduceOnly ? { reduceOnly: true } : {}),
    };

    if (cfg.dryRun) {
      const sim = o.levels ? walkBook(o.levels, rep.qty) : { filled: rep.qty, avgPrice: rep.limitPrice };
      rep.status = sim.filled >= rep.qty - EPS ? 'Filled' : 'Cancelled';
      rep.filledQty = sim.filled;
      rep.avgPrice = sim.avgPrice;
      rep.note =
        o.orderType === 'Market'
          ? 'DRY_RUN: ордер не отправлен; условно считаем исполненным по увиденному bid, комиссия неизвестна (0)'
          : 'DRY_RUN: ордер не отправлен; условно считаем исполненным по увиденному стакану, комиссия неизвестна (0)';
      this.simPos.set(inst.symbol, Number(((this.simPos.get(inst.symbol) ?? 0) + (side === 'Buy' ? rep.filledQty : -rep.filledQty)).toFixed(10)));
      rec.orders.push(rep);
      this.store.save();
      log.debug('DRY_RUN: отправил бы ордер POST /v5/order/create', request);
      this.logOrder(rep);
      return rep;
    }

    // Запись ДО отправки: после сбоя процесса по orderLinkId можно выяснить судьбу ордера.
    rec.orders.push(rep);
    this.store.save();
    // Тело запроса — DEBUG; запись об ордере (orderLinkId, цена, объём) уже сохранена в файл состояния.
    log.debug('Отправляю ордер', request);
    const t0 = performance.now();
    const res = await api.createOrder(request);
    rep.ackMs = Math.round(performance.now() - t0);
    if (res.ok) rep.orderId = res.orderId;
    else log.error(`Ордер ${orderLinkId}: ${res.definite ? 'биржа отклонила' : 'ответ не получен, проверяю, не был ли он принят'}: ${res.error}`);

    // Фактическое состояние — только из запроса ордера, ответу о приёме не доверяем.
    let info: OrderInfo | null;
    try {
      info = await this.awaitOrder(orderLinkId, res.ok ? 15_000 : res.definite ? 3_000 : 20_000);
    } catch (e) {
      rep.note = `состояние ордера не удалось запросить: ${errText(e)}`;
      this.store.save();
      throw new EntryHalt(`ордер ${orderLinkId} (${inst.symbol} ${side}): ${rep.note}`);
    }
    if (!info) {
      if (!res.ok && res.definite) {
        rep.status = 'NotPlaced';
        rep.note = res.error;
        this.store.save();
        this.logOrder(rep);
        return rep;
      }
      rep.note = res.ok ? 'биржа приняла ордер, но он не находится по orderLinkId' : `исход отправки неизвестен: ${res.error}`;
      this.store.save();
      throw new EntryHalt(`ордер ${orderLinkId} (${inst.symbol} ${side}): ${rep.note}`);
    }
    await this.applyOrderInfo(rep, info);
    this.store.save();
    this.logOrder(rep);
    if (!isTerminal(info.orderStatus)) {
      throw new EntryHalt(`IOC-ордер ${orderLinkId} остался в статусе ${info.orderStatus}`);
    }
    return rep;
  }

  /** Ждёт, пока ордер появится и придёт в конечный статус. null — ордер так и не найден. */
  private async awaitOrder(orderLinkId: string, maxWaitMs: number): Promise<OrderInfo | null> {
    const deadline = Date.now() + maxWaitMs;
    let last: OrderInfo | null = null;
    for (;;) {
      last = (await this.api.findOrder(orderLinkId)) ?? last;
      if (last && isTerminal(last.orderStatus)) return last;
      if (Date.now() >= deadline) return last;
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  /** Переносит в отчёт фактическое исполнение: статус и объём из ордера, цену/комиссию/время — из сделок. */
  private async applyOrderInfo(rep: OrderReport, info: OrderInfo): Promise<void> {
    rep.orderId = info.orderId;
    rep.status = info.orderStatus;
    rep.filledQty = info.cumExecQty;
    rep.avgPrice = info.avgPrice;
    rep.fee = info.cumExecFee;
    const why = [info.rejectReason, info.cancelType].filter((x) => x && x !== 'EC_NoError' && x !== 'UNKNOWN').join(' / ');
    if (why && info.orderStatus !== 'Filled') rep.note = why;
    if (!(info.cumExecQty > 0)) return;
    // Сделки могут появиться в истории с небольшой задержкой.
    for (let i = 0; i < 8; i++) {
      const execs = await this.api.getExecutions(info.orderId).catch(() => []);
      const q = execs.reduce((a, x) => a + x.execQty, 0);
      if (execs.length && Math.abs(q - info.cumExecQty) < EPS) {
        rep.avgPrice = execs.reduce((a, x) => a + x.execPrice * x.execQty, 0) / q;
        rep.fee = execs.reduce((a, x) => a + x.execFee, 0);
        rep.feeCurrency = execs[0]!.feeCurrency || null;
        rep.fillMs = Math.max(...execs.map((x) => x.execTime)) - Date.parse(rep.sentAt);
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    rep.note = [rep.note, 'сделки по ордеру не получены, цена и комиссия взяты из ордера'].filter(Boolean).join('; ');
  }

  /** Уточняет ордера, исход которых не был подтверждён (после сбоя или остановки входа). */
  private async resolvePending(rec: DayRecord): Promise<void> {
    for (const rep of rec.orders) {
      if (rep.simulated || isTerminal(rep.status) || rep.status === 'NotPlaced') continue;
      const info = await this.api.findOrder(rep.orderLinkId);
      if (info) {
        await this.applyOrderInfo(rep, info);
        log.info(`Уточнён ордер с невыясненным исходом: ${orderLine(rep)}`);
        log.debug('ОРДЕР (полностью)', rep);
      } else if (this.api.now() > rec.expiryMs) {
        rep.status = 'NotPlaced';
        rep.note = [rep.note, 'ордер на бирже не найден'].filter(Boolean).join('; ');
        log.warn('Ордер с невыясненным исходом на бирже не найден', { orderLinkId: rep.orderLinkId });
      }
    }
    this.store.save();
  }

  // ====================== итог входа ======================

  private async reportEntry(rec: DayRecord, marginBefore: ReturnType<typeof marginOf>, complete: boolean): Promise<void> {
    const { cfg, api } = this;
    const p = premiums(rec.orders);
    const legs = legsFromFills(rec.orders);
    const ml = maxLoss(legs, p.netCredit - p.fees);
    let marginAfter: ReturnType<typeof marginOf> | null = null;
    let positions: Position[] = [];
    if (legs.length) {
      if (!cfg.dryRun) await new Promise((r) => setTimeout(r, 2000)); // даём бирже пересчитать маржу
      marginAfter = marginOf(await api.getWallet());
      positions = cfg.dryRun ? [] : await api.getBtcOptionPositions();
    }
    rec.entry = {
      complete,
      legs: legs.map((l) => ({ symbol: l.symbol, qty: l.qty })),
      premiumSold: r2(p.sold),
      premiumBought: r2(p.bought),
      netCredit: r2(p.netCredit),
      tradeFees: r2(p.fees),
      maxLoss: Number.isFinite(ml) ? r2(ml) : 'UNBOUNDED',
      marginBefore,
      marginAfter,
      positionMargin: positions.map((x) => ({ symbol: x.symbol, side: x.side, size: x.size, positionIM: x.positionIM, positionMM: x.positionMM })),
      note: cfg.dryRun ? 'DRY_RUN: ордера не отправлялись, маржа «после» равна марже «до», комиссии не учтены' : null,
    };
    this.store.save();
    const verdict = complete
      ? 'iron fly собран полностью'
      : !legs.length
        ? 'сделки нет, позиции нет'
        : rec.closeWings
          ? 'сделки нет, крылья ещё не закрыты — попытки продолжаются'
          : 'позиция неполная, оставлена до расчёта (риск ограничен крыльями)';
    log.info(
      `ИТОГ ВХОДА ${rec.day}: ${verdict}; кредит ${r2(p.netCredit)} $, комиссии ${r2(p.fees)} $, ` +
        `maxLoss ${Number.isFinite(ml) ? r2(ml) + ' $' : 'НЕ ОГРАНИЧЕН'}; маржа до: ${marginLine(marginBefore)}; после: ${marginLine(marginAfter)}`,
    );
    log.debug('ИТОГ ВХОДА (полностью)', rec.entry);
    if (!Number.isFinite(ml)) this.fail(rec, 'КРИТИЧНО: по записям бота есть непокрытый проданный колл — проверьте счёт вручную');
    if (!cfg.dryRun && legs.length) {
      const actual = new Map(positions.map((x) => [x.symbol, x.side === 'Sell' ? -x.size : x.size]));
      const diffs = legs.filter((l) => Math.abs((actual.get(l.symbol) ?? 0) - l.qty) > EPS).map((l) => `${l.symbol}: ожидалось ${l.qty}, на бирже ${actual.get(l.symbol) ?? 0}`);
      if (diffs.length || actual.size !== legs.length) this.fail(rec, `позиции на бирже отличаются от записей бота: ${diffs.join('; ') || 'лишние позиции'}`);
    }
  }

  // ====================== расчёт ======================

  /** true — день рассчитан и закрыт; false — данных биржи ещё нет, повторить позже. */
  private async settle(rec: DayRecord): Promise<boolean> {
    const { api } = this;
    await this.resolvePending(rec);
    const legs = legsFromFills(rec.orders);
    if (!rec.orders.some((o) => o.filledQty > 0)) {
      rec.phase = 'settled';
      rec.dayPnl = 0;
      rec.notes.push('исполненных ордеров не оказалось — рассчитывать нечего');
      this.store.state.daysSettled++;
      this.store.save();
      this.emitSummary(rec);
      return true;
    }

    // Если позиция закрыта до экспирации (крылья несостоявшейся сделки), поставки нет:
    // итог дня — только премии и комиссии.
    const closedEarly = legs.length === 0;
    const dp = closedEarly ? null : await api.getDeliveryPrice(legs[0]!.symbol);
    if (!closedEarly && !dp) {
      this.once(`dp:${rec.day}`, 'info', `Расчёт ${rec.day}: цена поставки ещё не опубликована, повтор раз в минуту`);
      return false;
    }

    // Фактические записи биржи о поставке (в DRY_RUN позиций не было — записей нет).
    let records: Awaited<ReturnType<Bybit['getDeliveryRecords']>> = [];
    let deliveryFee = 0;
    if (!rec.dryRun && !closedEarly) {
      const all = await api.getDeliveryRecords(rec.expiryMs - 3_600_000);
      records = all.filter((r) => legs.some((l) => l.symbol === r.symbol));
      const missing = legs.filter((l) => !records.some((r) => r.symbol === l.symbol));
      if (missing.length && api.now() < rec.expiryMs + DELIVERY_RECORD_GRACE_MS) {
        this.once(`dr:${rec.day}`, 'info', `Расчёт ${rec.day}: записи о поставке ещё не появились, повтор раз в минуту до ${iso(rec.expiryMs + DELIVERY_RECORD_GRACE_MS)}`, {
          missing: missing.map((l) => l.symbol),
        });
        return false;
      }
      if (missing.length) this.fail(rec, `нет записей биржи о поставке по: ${missing.map((l) => l.symbol).join(', ')} — комиссия за поставку по ним неизвестна`);
      deliveryFee = records.reduce((a, r) => a + r.fee, 0);
      for (const r of records) {
        const leg = legs.find((l) => l.symbol === r.symbol)!;
        if (Math.abs(r.position - Math.abs(leg.qty)) > EPS) this.fail(rec, `размер в записи о поставке ${r.symbol} (${r.position}) не совпадает с записями бота (${leg.qty})`);
      }
    }

    const res = dayResult(rec.orders, dp?.price ?? 0, deliveryFee);
    const traded = new Set(rec.orders.filter((o) => o.filledQty > 0).map((o) => o.symbol));

    // Сверка с журналом операций счёта: фактическое изменение баланса по нашим символам.
    let exchange: Record<string, unknown> | null = null;
    if (!rec.dryRun) {
      try {
        const from = Date.parse(rec.orders[0]!.sentAt) - 60_000;
        const tx = (await api.getOptionTxLog(from, Math.min(api.now(), from + 7 * 86_400_000 - 1))).filter((t) => traded.has(t.symbol));
        const sum = (type: string, f: (t: (typeof tx)[number]) => number) => r2(tx.filter((t) => t.type === type).reduce((a, t) => a + f(t), 0));
        const cashChange = r2(tx.reduce((a, t) => a + t.change, 0));
        exchange = {
          entries: tx.length,
          tradeCashFlow: sum('TRADE', (t) => t.cashFlow),
          tradeFees: sum('TRADE', (t) => t.fee),
          deliveryCashFlow: sum('DELIVERY', (t) => t.cashFlow),
          deliveryFees: sum('DELIVERY', (t) => t.fee),
          cashChange,
          diffVsComputedPnl: r2(cashChange - res.pnl),
        };
      } catch (e) {
        this.fail(rec, `журнал операций для сверки получить не удалось: ${errText(e)}`);
      }
    }

    rec.settlement = {
      closedBeforeExpiry: closedEarly,
      deliveryPrice: dp?.price ?? null,
      deliveryTime: dp ? iso(dp.time) : null,
      payouts: res.payouts.map((x) => ({ symbol: x.symbol, qty: x.qty, payout: r2(x.payout) })),
      payoutTotal: r2(res.payoutTotal),
      deliveryFee: rec.dryRun ? null : r2(deliveryFee),
      deliveryRecords: records.map((r) => ({ symbol: r.symbol, side: r.side, position: r.position, deliveryPrice: r.deliveryPrice, fee: r.fee, deliveryRpl: r.deliveryRpl })),
      exchangeTxLog: exchange,
      netCredit: r2(res.netCredit),
      tradeFees: r2(res.tradeFees),
      note:
        [
          closedEarly ? 'сделка не состоялась: купленные крылья закрыты по рынку до экспирации, поставки нет' : null,
          rec.dryRun ? 'DRY_RUN: теоретический итог по условным ценам, без комиссий' : null,
        ]
          .filter(Boolean)
          .join('; ') || null,
    };
    rec.dayPnl = r2(res.pnl);
    rec.phase = 'settled';
    this.store.state.cumulativePnl = r2(this.store.state.cumulativePnl + res.pnl);
    this.store.state.daysSettled++;
    this.store.save();

    // Одна строка итога; выплаты по ногам и сверка целиком — в DEBUG и в DAY_SUMMARY.settlement.
    const parts = closedEarly
      ? ['позиция закрыта до экспирации, поставки нет']
      : [
          `поставка ${dp!.price}`,
          `выплаты ${r2(res.payoutTotal)} $`,
          `комиссия за поставку ${rec.dryRun ? 'н/д (DRY_RUN)' : r2(deliveryFee) + ' $'}`,
        ];
    parts.push(`кредит ${r2(res.netCredit)} $`, `комиссии ${r2(res.tradeFees)} $`);
    if (exchange) parts.push(`расхождение с журналом биржи ${exchange.diffVsComputedPnl} $`);
    log.debug(`РАСЧЁТ ${rec.day} (полностью)`, rec.settlement);
    log.info(
      `ИТОГ ДНЯ ${rec.day}: ${rec.dayPnl} $ (${parts.join(', ')}); ` +
        `накопленный итог: ${this.store.state.cumulativePnl} $ за ${this.store.state.daysSettled} дн.`,
    );
    this.emitSummary(rec);
    return true;
  }

  /** Одна итоговая строка дня в JSON — её удобно вылавливать из лога по метке DAY_SUMMARY. */
  private emitSummary(rec: DayRecord): void {
    log.info('DAY_SUMMARY', {
      day: rec.day,
      dryRun: rec.dryRun,
      status: rec.phase,
      skipReason: rec.skipReason,
      snapshot: rec.snapshot,
      orders: rec.orders,
      entry: rec.entry,
      settlement: rec.settlement,
      dayPnl: rec.dayPnl,
      cumulativePnl: this.store.state.cumulativePnl,
      daysSettled: this.store.state.daysSettled,
      notes: rec.notes,
      errors: rec.errors,
    });
  }

  // ====================== ожидание ======================

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.stop.aborted || ms <= 0) return resolve();
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.stop.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      this.stop.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async sleepUntil(targetMs: number, why: string): Promise<void> {
    const wait = targetMs - this.api.now();
    if (wait > WAIT_LOG_MIN_MS) log.info(`Жду до ${iso(targetMs)}: ${why}`);
    else if (wait > 5000) log.debug(`Жду до ${iso(targetMs)}: ${why}`);
    while (!this.stop.aborted) {
      const left = targetMs - this.api.now();
      if (left <= 0) return;
      await this.sleep(Math.min(left, MAX_SLEEP_CHUNK_MS));
      // При долгом ожидании подстраиваем часы под биржу.
      if (left > MAX_SLEEP_CHUNK_MS && !this.stop.aborted) await this.api.syncTime().catch(() => undefined);
    }
  }
}
