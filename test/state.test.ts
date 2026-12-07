import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../src/state.ts';

test('состояние: старый файл с теневыми полями читается, поля убираются при сохранении', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'state-')), 'state.json');
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      cumulativePnl: 12.5,
      potentialCumulativePnl: 20,
      daysSettled: 1,
      days: {
        '2026-12-05': { day: '2026-12-05', phase: 'skipped', dayPnl: 0, potentialDayPnl: 7.5, shadow: { status: 'settled', pnl: 7.5 } },
      },
    }),
  );
  const store = new StateStore(path);
  assert.equal(store.state.cumulativePnl, 12.5);
  assert.equal(store.state.daysSettled, 1);
  assert.equal(store.state.days['2026-12-05']!.phase, 'skipped');
  store.save();
  const saved = readFileSync(path, 'utf8');
  assert.doesNotMatch(saved, /potential|shadow/);
});
