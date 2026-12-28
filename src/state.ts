// Состояние по дням в локальном JSON-файле: защищает от повторного входа после перезапуска.
// Запись атомарная (временный файл + переименование).

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { OptType, Side } from './logic.ts';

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
  /** Лучшая цена стакана перед отправкой: разница с avgPrice — проскальзывание. Нет у рыночных и старых ордеров. */
  bestPrice?: number;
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
  note: string | null;
}

export type Phase = 'entering' | 'open' | 'skipped' | 'settled';

export interface DayRecord {
  day: string;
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
}

export interface State {
  version: 1;
  days: Record<string, DayRecord>;
}

export function newDayRecord(day: string, expiryMs: number): DayRecord {
  return {
    day,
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
  };
}

export class StateStore {
  state: State;

  constructor(private readonly path: string) {
    this.state = { version: 1, days: {} };
    if (existsSync(path)) {
      // Повреждённый файл — намеренно фатальная ошибка: без состояния возможен повторный вход.
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as State;
      if (parsed.version !== 1 || typeof parsed.days !== 'object' || parsed.days === null) {
        throw new Error(`Файл состояния ${path} имеет неизвестный формат`);
      }
      // Только известные поля: удалённые из формата (cumulativePnl, daysSettled) исчезнут при следующей записи.
      this.state = { version: 1, days: parsed.days };
    }
  }

  save(): void {
    const tmp = this.path + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.path);
  }
}
