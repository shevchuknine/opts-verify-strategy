// Лог только в консоль, без отметок времени: их ставит Railway.
// Уровень DEBUG (полные JSON ордеров, запросов, снимка рынка, повторы ожиданий) выводится
// только при LOG_LEVEL=debug; по умолчанию — INFO и выше.

export type Level = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

let debugEnabled = false;

export function setLogDebug(on: boolean): void {
  debugEnabled = on;
}

function line(level: Level, msg: string, data?: unknown): string {
  const tail = data === undefined ? '' : ' ' + JSON.stringify(data);
  return `${level.padEnd(5)} ${msg}${tail}`;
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
