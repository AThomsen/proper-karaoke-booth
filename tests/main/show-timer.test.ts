import { strict as assert } from 'node:assert';
import { createHook } from 'node:async_hooks';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { scheduleShowTimer, type ShowTimer } from '../../src/main/show-timer';

test('cancellation between timer selection and callback dispatch leaves the runner intact', async () => {
  let selected = -1, constructing = false, cancelledAtDispatch = 0, work = 0;
  let timer: ShowTimer;
  // Only inject the race on the exact timer created synchronously below.
  // Never run assertions or async operations inside a Node hook.
  const hook = createHook({
    init(id, kind) { if (constructing && kind === 'Timeout') selected = id; },
    before(id) {
      if (id === selected) {
        cancelledAtDispatch++;
        timer.cancel();
      }
    },
  });
  hook.enable();
  try {
    constructing = true;
    timer = scheduleShowTimer(() => work++, 1);
    constructing = false;
    await wait(25);
    assert.equal(cancelledAtDispatch, 1);
    assert.equal(work, 0);
  } finally { hook.disable(); }
  await new Promise<void>(resolve => scheduleShowTimer(resolve, 1));
});

test('ordinary cancellation and cancellation from inside a callback preserve the successor', async () => {
  const calls: string[] = [];
  const removed = scheduleShowTimer(() => calls.push('removed'), 1);
  removed.unref();
  removed.cancel();
  removed.cancel();
  await new Promise<void>(resolve => {
    const active = scheduleShowTimer(() => {
      calls.push('active');
      scheduleShowTimer(() => { calls.push('next'); resolve(); }, 1);
      active.cancel();
    }, 1);
  });
  assert.deepEqual(calls, ['active', 'next']);
});
