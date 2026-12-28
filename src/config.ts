import { existsSync } from 'node:fs';
import { parseHhMm } from './logic.ts';

export interface Config {
  apiKey: string;
  apiSecret: string;
  baseUrl: string;
  entryTimeUtc: string;
  entryMinutes: number;
  wingDistance: number;
  /** Предел суммы лучших ask двух крыльев, $ за 1 BTC: дороже — день пропускается, ровно предел — вход. */
  wingMaxAskSum: number;
  /** Торговый депозит, $: из него считается максимальный размер позиции. */
  tradingDeposit: number;
  /** Маржа, $, которую выделяем на каждые 0.01 BTC позиции. */
  marginPerLot: number;
  /** На сколько уровней можно уйти от лучшей цены стакана: 0 — только лучший уровень. */
  bookLevelsAway: number;
  stateFile: string;
  logLevel: 'info' | 'debug';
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

function requiredNum(name: string, raw: string | undefined, min: number): number {
  if (raw === undefined || raw.trim() === '') throw new Error(`${name} не задан: без него размер позиции не посчитать`);
  return num(name, raw, 0, { min });
}

/** Читает .env (если есть) и окружение. Бросает ошибку при любой некорректности — бот не стартует. */
export function loadConfig(envFile = '.env'): Config {
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const e = process.env;

  const apiKey = (e.BYBIT_API_KEY ?? '').trim();
  const apiSecret = (e.BYBIT_API_SECRET ?? '').trim();
  if (!apiKey || !apiSecret) {
    throw new Error('BYBIT_API_KEY и BYBIT_API_SECRET должны быть заданы в .env');
  }

  const entryTimeUtc = (e.ENTRY_TIME_UTC ?? '05:45').trim();
  const entryMinutes = parseHhMm(entryTimeUtc);
  if (entryMinutes >= 8 * 60) throw new Error('ENTRY_TIME_UTC должно быть раньше экспирации 08:00 UTC');

  const tradingDeposit = requiredNum('TRADING_DEPOSIT', e.TRADING_DEPOSIT, 1);
  const marginPerLot = requiredNum('MARGIN_PER_LOT', e.MARGIN_PER_LOT, 1);
  if (tradingDeposit < marginPerLot) {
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
    baseUrl: (e.BYBIT_BASE_URL ?? 'https://api.bybit.com').trim().replace(/\/+$/, ''),
    entryTimeUtc,
    entryMinutes,
    wingDistance: num('WING_DISTANCE', e.WING_DISTANCE, 1500, { min: 1 }),
    wingMaxAskSum: num('WING_MAX_ASK_SUM', e.WING_MAX_ASK_SUM, 65, { min: 1 }),
    tradingDeposit,
    marginPerLot,
    bookLevelsAway,
    stateFile: (e.STATE_FILE ?? '').trim() || 'state.json',
    logLevel,
  };
}

/** Параметры для лога при старте — без ключей. */
export function publicParams(c: Config): Record<string, unknown> {
  const { apiKey: _k, apiSecret: _s, entryMinutes: _m, ...rest } = c;
  return rest;
}
