import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newDayRecord, StateStore } from '../src/state.ts';

test('состояние: сохраняется и читается обратно, чужой формат — ошибка', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'state-')), 'state.json');
  const a = new StateStore(path);
  a.state.days['2026-12-05'] = newDayRecord('2026-12-05', 0);
  a.save();
  assert.deepEqual(new StateStore(path).state, a.state);
  writeFileSync(path, JSON.stringify({ version: 2, days: {} }));
  assert.throws(() => new StateStore(path), /неизвестный формат/);
});

test('состояние: удалённые поля старого файла отбрасываются, дни сохраняются', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'state-')), 'state.json');
  const days = { '2026-12-05': { ...newDayRecord('2026-12-05', 0), dayPnl: 1.5 } };
  writeFileSync(path, JSON.stringify({ version: 1, cumulativePnl: 12.5, daysSettled: 1, days }));
  new StateStore(path).save();
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 1, days });
});
