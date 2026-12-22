import { setTimeout as delay } from 'node:timers/promises';
import { Bot } from './bot.ts';
import { Bybit } from './bybit.ts';
import { loadConfig } from './config.ts';
import { errText, log, setLogDebug } from './log.ts';
import { StateStore } from './state.ts';

/** Пауза перед выходом с ошибкой: сам Railway интервал между перезапусками задать не даёт. */
const RESTART_PAUSE_MS = 60_000;

async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    log.error(`Конфигурация: ${errText(e)}`);
    process.exit(1);
  }
  setLogDebug(cfg.logLevel === 'debug');

  const api = new Bybit(cfg.baseUrl, cfg.apiKey, cfg.apiSecret);
  const store = new StateStore(cfg.stateFile);
  const stopper = new AbortController();
  const bot = new Bot(cfg, api, store, stopper.signal);

  let signals = 0;
  const onSignal = (name: string) => {
    signals++;
    if (signals > 1) {
      log.warn(`${name} повторно — немедленный выход`);
      process.exit(1);
    }
    log.info(
      bot.busy
        ? `${name}: идёт вход — дождусь его завершения и остановлюсь (повторный сигнал прервёт немедленно)`
        : `${name}: останавливаюсь. Открытые позиции, если есть, остаются на бирже до расчёта`,
    );
    stopper.abort();
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  try {
    await bot.start();
    await bot.runLoop();
  } catch (e) {
    log.error(`Фатальная ошибка: ${errText(e)}. Завершаюсь через ${RESTART_PAUSE_MS / 1000} с, затем перезапуск по правилам Railway`);
    await delay(RESTART_PAUSE_MS, undefined, { signal: stopper.signal }).catch(() => undefined);
    // Остановили во время паузы (например, новый деплой) — это не падение.
    if (!stopper.signal.aborted) process.exit(1);
  }
  log.info('Остановлен');
}

main().catch((e) => {
  log.error(`Фатальная ошибка: ${errText(e)}`);
  process.exit(1);
});
