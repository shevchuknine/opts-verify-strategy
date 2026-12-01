// Лог только в консоль. Каждая строка начинается с отметки времени UTC (ISO 8601, суффикс Z).
// Уровень DEBUG (полные JSON ордеров, запросов, снимка рынка, повторы ожиданий) выводится
// только при LOG_LEVEL=debug; по умолчанию — INFO и выше.

export type Level = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

let clockOffsetMs = 0;
let debugEnabled = false;

export function setLogDebug(on: boolean): void {
  debugEnabled = on;
}

/** Сдвиг локальных часов относительно сервера биржи — чтобы время в логе совпадало с биржевым. */
export function setLogClockOffset(ms: number): void {
  clockOffsetMs = ms;
}

function line(level: Level, msg: string, data?: unknown): string {
  const ts = new Date(Date.now() + clockOffsetMs).toISOString();
  const tail = data === undefined ? '' : ' ' + JSON.stringify(data);
  return `${ts} ${level.padEnd(5)} ${msg}${tail}`;
}

export const log = {
  debug(msg: string, data?: unknown): void {
    if (debugEnabled) console.log(line('DEBUG', msg, data));
  },
  info(msg: string, data?: unknown): void {
    console.log(line('INFO', msg, data));
  },
  warn(msg: string, data?: unknown): void {
    console.log(line('WARN', msg, data));
  },
  error(msg: string, data?: unknown): void {
    console.log(line('ERROR', msg, data));
  },
};

export function errText(e: unknown): string {
  if (e instanceof Error) return e.cause ? `${e.message} (${errText(e.cause)})` : e.message;
  return String(e);
}
