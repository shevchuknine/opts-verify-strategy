import { existsSync } from 'node:fs';
import { parseHhMm } from './logic.ts';

export interface Config {
  apiKey: string;
  apiSecret: string;
  dryRun: boolean;
  dryRunNow: boolean;
  baseUrl: string;
  entryTimeUtc: string;
  entryMinutes: number;
  wingDistance: number;
  /** Максимальный объём ноги, BTC, когда размер по депозиту не задан (tradingDeposit === null). */
  qty: number;
  /** Торговый депозит, $; null — максимум берётся из ORDER_QTY. */
  tradingDeposit: number | null;
  /** Маржа, $, которую выделяем на каждые 0.01 BTC позиции. Задана тогда и только тогда, когда задан депозит. */
  marginPerLot: number | null;
  /** На сколько уровней можно уйти от лучшей цены стакана: 0 — только лучший уровень. */
  bookLevelsAway: number;
  minMinutesToExpiry: number;
  sellRetries: number;
  sellRetryPauseSec: number;
  stateFile: string;
  logLevel: 'info' | 'debug';
  /** Отметка времени в начале каждой строки лога (на Railway не нужна — время ставит платформа). */
  logTimestamps: boolean;
}

function bool(name: string, raw: string | undefined, required: boolean, def = false): boolean {
  if (raw === undefined || raw.trim() === '') {
    if (required) throw new Error(`${name} не задан. Укажите в .env явно: ${name}=true или ${name}=false`);
    return def;
  }
  const v = raw.trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(`${name} должен быть true или false, получено: "${raw}"`);
}

function num(name: string, raw: string | undefined, def: number, opts: { min: number; int?: boolean }): number {
  if (raw === undefined || raw.trim() === '') return def;
  const v = Number(raw.trim().replace(',', '.'));
  if (!Number.isFinite(v)) throw new Error(`${name}: не число: "${raw}"`);
  if (v < opts.min) throw new Error(`${name}: должно быть не меньше ${opts.min}, получено ${v}`);
  if (opts.int && !Number.isInteger(v)) throw new Error(`${name}: должно быть целым, получено ${v}`);
  return v;
}

/** Биржа отдаёт по опционам не больше 25 уровней: лучший + 24. */
const MAX_LEVELS_AWAY = 24;

function optNum(name: string, raw: string | undefined, min: number): number | null {
  return raw === undefined || raw.trim() === '' ? null : num(name, raw, 0, { min });
}

/** Читает .env (если есть) и окружение. Бросает ошибку при любой некорректности — бот не стартует. */
export function loadConfig(envFile = '.env'): Config {
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const e = process.env;

  const dryRun = bool('DRY_RUN', e.DRY_RUN, true);
  const dryRunNow = bool('DRY_RUN_NOW', e.DRY_RUN_NOW, false);
  if (dryRunNow && !dryRun) throw new Error('DRY_RUN_NOW=true разрешён только вместе с DRY_RUN=true');

  const apiKey = (e.BYBIT_API_KEY ?? '').trim();
  const apiSecret = (e.BYBIT_API_SECRET ?? '').trim();
  if (!apiKey || !apiSecret) {
    throw new Error('BYBIT_API_KEY и BYBIT_API_SECRET должны быть заданы в .env (нужны и в DRY_RUN: баланс, позиции, ордера читаются по-настоящему)');
  }

  const entryTimeUtc =(e.ENTRY_TIME_UTC ?? '05:45').trim();
  const entryMinutes = parseHhMm(entryTimeUtc);
  if (entryMinutes >= 8 * 60) throw new Error('ENTRY_TIME_UTC должно быть раньше экспирации 08:00 UTC');

  const tradingDeposit = optNum('TRADING_DEPOSIT', e.TRADING_DEPOSIT, 1);
  const marginPerLot = optNum('MARGIN_PER_LOT', e.MARGIN_PER_LOT, 1);
  if ((tradingDeposit === null) !== (marginPerLot === null)) {
    throw new Error('TRADING_DEPOSIT и MARGIN_PER_LOT задаются только вместе: по одной из них размер позиции не посчитать');
  }
  if (tradingDeposit !== null && marginPerLot !== null && tradingDeposit < marginPerLot) {
    throw new Error(`TRADING_DEPOSIT (${tradingDeposit}) меньше MARGIN_PER_LOT (${marginPerLot}): не хватает даже на 0.01 BTC`);
  }
  const bookLevelsAway = num('BOOK_LEVELS_AWAY', e.BOOK_LEVELS_AWAY, 0, { min: 0, int: true });
  if (bookLevelsAway > MAX_LEVELS_AWAY) {
    throw new Error(`BOOK_LEVELS_AWAY: не больше ${MAX_LEVELS_AWAY} (биржа отдаёт 25 уровней по опционам), получено ${bookLevelsAway}`);
  }

  const logLevel = (e.LOG_LEVEL ?? '').trim().toLowerCase() || 'info';
  if (logLevel !== 'info' && logLevel !== 'debug') {
    throw new Error(`LOG_LEVEL должен быть info или debug, получено: "${e.LOG_LEVEL}"`);
  }

  return {
    apiKey,
    apiSecret,
    dryRun,
    dryRunNow,
    baseUrl: (e.BYBIT_BASE_URL ?? 'https://api.bybit.com').trim().replace(/\/+$/, ''),
    entryTimeUtc,
    entryMinutes,
    wingDistance: num('WING_DISTANCE', e.WING_DISTANCE, 1500, { min: 1 }),
    qty: num('ORDER_QTY', e.ORDER_QTY, 0.01, { min: 0.0000001 }),
    tradingDeposit,
    marginPerLot,
    bookLevelsAway,
    minMinutesToExpiry: num('MIN_MINUTES_TO_EXPIRY', e.MIN_MINUTES_TO_EXPIRY, 75, { min: 1 }),
    sellRetries: num('SELL_RETRIES', e.SELL_RETRIES, 5, { min: 0, int: true }),
    sellRetryPauseSec: num('SELL_RETRY_PAUSE_SEC', e.SELL_RETRY_PAUSE_SEC, 10, { min: 1 }),
    stateFile: (e.STATE_FILE ?? '').trim() || (dryRun ? 'state.dry-run.json' : 'state.json'),
    logLevel,
    logTimestamps: bool('LOG_TIMESTAMPS', e.LOG_TIMESTAMPS, false, false),
  };
}

/** Параметры для лога при старте — без ключей. */
export function publicParams(c: Config): Record<string, unknown> {
  const { apiKey: _k, apiSecret: _s, entryMinutes: _m, ...rest } = c;
  return rest;
}
