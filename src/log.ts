// Лог только в консоль. Отметки времени в строке по умолчанию нет — её ставит Railway;
// LOG_TIMESTAMPS=true возвращает её (UTC, ISO 8601, по часам биржи) для локального запуска.
// Уровень DEBUG (полные JSON ордеров, запросов, снимка рынка, повторы ожиданий) выводится
// только при LOG_LEVEL=debug; по умолчанию — INFO и выше.

export type Level = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

let clockOffsetMs = 0;
let debugEnabled = false;
let timestampsEnabled = false;

export function setLogDebug(on: boolean): void {
  debugEnabled = on;
}

export function setLogTimestamps(on: boolean): void {
  timestampsEnabled = on;
}

/** Сдвиг локальных часов относительно сервера биржи — чтобы время в логе совпадало с биржевым. */
export function setLogClockOffset(ms: number): void {
  clockOffsetMs = ms;
}

function line(level: Level, msg: string, data?: unknown): string {
  const ts = timestampsEnabled ? new Date(Date.now() + clockOffsetMs).toISOString() + ' ' : '';
  const tail = data === undefined ? '' : ' ' + JSON.stringify(data);
  return `${ts}${level.padEnd(5)} ${msg}${tail}`;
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
