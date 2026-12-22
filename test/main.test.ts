// Запуск настоящего процесса против локального сервера, который отвечает отказом.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('остановка во время паузы перед перезапуском: выход сразу и с кодом 0', async () => {
  const server = createServer((_, res) => res.writeHead(403).end('blocked')).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = mkdtempSync(join(tmpdir(), 'main-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    env: {
      PATH: process.env.PATH,
      BYBIT_API_KEY: 'k',
      BYBIT_API_SECRET: 's',
      TRADING_DEPOSIT: '100',
      MARGIN_PER_LOT: '25',
      STATE_FILE: join(dir, 'state.json'),
      BYBIT_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    },
  });
  const exited = once(child, 'exit');
  let out = '';
  let stopped = false;
  for await (const chunk of child.stdout) {
    out += chunk;
    if (!stopped && out.includes('Завершаюсь через 60 с')) stopped = child.kill('SIGTERM');
  }
  const [code] = await exited;
  server.close();
  assert.match(out, /проверка API при старте не прошла/);
  assert.match(out, /Остановлен/);
  assert.equal(code, 0);
});
