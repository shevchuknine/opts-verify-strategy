import { Bot } from './bot.ts';
import { Bybit } from './bybit.ts';
import { loadConfig } from './config.ts';
import { errText, log, setLogDebug, setLogTimestamps } from './log.ts';
import { StateStore } from './state.ts';

async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    log.error(`Конфигурация: ${errText(e)}`);
    process.exit(1);
  }
  setLogDebug(cfg.logLevel === 'debug');
  setLogTimestamps(cfg.logTimestamps);

  const api = new Bybit(cfg.baseUrl, cfg.apiKey, cfg.apiSecret);
  const store = new StateStore(cfg.dryRunNow ? null : cfg.stateFile);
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

  await bot.start();
  if (cfg.dryRunNow) await bot.runOnceNow();
  else await bot.runLoop();
  log.info('Остановлен');
}

main().catch((e) => {
  log.error(`Фатальная ошибка: ${errText(e)}`);
  process.exit(1);
});
