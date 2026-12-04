// Состояние по дням в локальном JSON-файле: защищает от повторного входа после перезапуска
// и хранит накопленный итог. Запись атомарная (временный файл + переименование).

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { FeeRates, Fill, OptType, Side } from './logic.ts';

export interface OrderReport {
  /** Назначение ордера: WC/WP — крыло колл/пут, SC/SP — продажа колл/пут K0, XC/XP — закрытие крыла. */
  tag: string;
  symbol: string;
  type: OptType;
  strike: number;
  side: Side;
  orderType: 'Limit' | 'Market';
  /** Лимитная цена; для рыночного ордера — bid, увиденный перед отправкой (для справки). */
  limitPrice: number;
  qty: number;
  orderLinkId: string;
  orderId: string | null;
  /** Pending — записан перед отправкой, исход ещё не подтверждён. */
  status: string;
  filledQty: number;
  avgPrice: number;
  fee: number;
  feeCurrency: string | null;
  sentAt: string;
  /** Время от отправки до ответа биржи о приёме, мс */
  ackMs: number | null;
  /** Время от отправки до последнего исполнения (по времени биржи), мс */
  fillMs: number | null;
  simulated: boolean;
  note: string | null;
}

export type Phase = 'entering' | 'open' | 'skipped' | 'settled';

/**
 * Теневая позиция дня, пропущенного из-за дорогих крыльев: что было бы при входе без предела цены крыла.
 * Ордеров нет; исполнения условные (как в DRY_RUN), комиссии — оценка по ставкам биржи.
 */
export interface ShadowRecord {
  status: 'open' | 'settled';
  k0: number;
  callWingStrike: number;
  putWingStrike: number;
  indexPrice: number;
  feeRates: FeeRates & { tradeRateSource: string };
  fills: Fill[];
  entry: { netCredit: number; tradeFees: number; maxLoss: number | 'UNBOUNDED' };
  settlement: Record<string, unknown> | null;
  pnl: number | null;
}

export interface DayRecord {
  day: string;
  dryRun: boolean;
  phase: Phase;
  expiryMs: number;
  skipReason: string | null;
  /** true — сделка не состоялась, купленные крылья надо закрыть по рынку (попытки раз в минуту до экспирации). */
  closeWings: boolean;
  notes: string[];
  errors: string[];
  snapshot: Record<string, unknown> | null;
  orders: OrderReport[];
  entry: Record<string, unknown> | null;
  settlement: Record<string, unknown> | null;
  dayPnl: number | null;
  /** Потенциальный PnL дня: факт, а для пропуска из-за дорогих крыльев — итог тени (null, пока тень не рассчитана). */
  potentialDayPnl?: number | null;
  /** Теневая позиция; поля нет в записях до её появления. */
  shadow?: ShadowRecord | null;
}

export interface State {
  version: 1;
  cumulativePnl: number;
  /** Потенциальный итог: факт + тени. В старых файлах поля нет — стартует с cumulativePnl. */
  potentialCumulativePnl: number;
  daysSettled: number;
  days: Record<string, DayRecord>;
}

export function newDayRecord(day: string, dryRun: boolean, expiryMs: number): DayRecord {
  return {
    day,
    dryRun,
    phase: 'entering',
    expiryMs,
    skipReason: null,
    closeWings: false,
    notes: [],
    errors: [],
    snapshot: null,
    orders: [],
    entry: null,
    settlement: null,
    dayPnl: null,
    potentialDayPnl: null,
    shadow: null,
  };
}

export class StateStore {
  state: State;

  /** path=null — состояние только в памяти (разовый прогон DRY_RUN_NOW). */
  constructor(private readonly path: string | null) {
    this.state = { version: 1, cumulativePnl: 0, potentialCumulativePnl: 0, daysSettled: 0, days: {} };
    if (path && existsSync(path)) {
      // Повреждённый файл — намеренно фатальная ошибка: без состояния возможен повторный вход.
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as State;
      if (parsed.version !== 1 || typeof parsed.days !== 'object' || parsed.days === null) {
        throw new Error(`Файл состояния ${path} имеет неизвестный формат`);
      }
      // До появления тени потенциальный итог совпадал с фактическим.
      parsed.potentialCumulativePnl ??= parsed.cumulativePnl;
      this.state = parsed;
    }
  }

  save(): void {
    if (!this.path) return;
    const tmp = this.path + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.path);
  }
}
