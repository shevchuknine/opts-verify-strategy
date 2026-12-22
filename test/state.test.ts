import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newDayRecord, StateStore } from '../src/state.ts';

test('состояние: сохраняется и читается обратно, чужой формат — ошибка', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'state-')), 'state.json');
  const a = new StateStore(path);
  a.state.cumulativePnl = 12.5;
  a.state.daysSettled = 1;
  a.state.days['2026-12-05'] = newDayRecord('2026-12-05', false, 0);
  a.save();
  assert.deepEqual(new StateStore(path).state, a.state);
  writeFileSync(path, JSON.stringify({ version: 2, days: {} }));
  assert.throws(() => new StateStore(path), /неизвестный формат/);
});
