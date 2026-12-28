import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createBumperPlayer, type BumperRequest } from '../../src/display/bumper-player';

/** Fake decoder retains retired elements so their delayed native events can be delivered. */
test('retired bumper events cannot affect a newer playing generation', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  const elements: FakeAudio[] = [];
  class FakeAudio extends EventTarget {
    src = ''; volume = 1; muted = false; paused = true;
    constructor() { super(); elements.push(this); }
    async setSinkId(_id: string) {}
    async play() { this.paused = false; }
    pause() { this.paused = true; }
    removeAttribute(name: string) { if (name === 'src') this.src = ''; }
    load() {}
  }
  Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
  try {
    const events: { type: 'ended' | 'error' | 'position'; generation: string; position?: number }[] = [];
    const outcomes = new Map<string, (value: { id: string; ok: boolean; error?: string }) => void>();
    const player = createBumperPlayer(value => outcomes.get(value.id)?.(value), value => events.push(value));
    const command = (request: BumperRequest) => new Promise<{ id: string; ok: boolean; error?: string }>(resolve => {
      outcomes.set(request.id, resolve);
      player.handle(request);
    });
    assert.equal((await command({ id: 'a', action: 'start', generation: 'a', src: 'a', volume: .5, deviceId: 'speaker' })).ok, true);
    const first = elements.at(-1)!;
    assert.equal((await command({ id: 'b', action: 'start', generation: 'b', src: 'b', volume: .4, deviceId: 'speaker' })).ok, true);
    const second = elements.at(-1)!;
    assert.notEqual(first, second);
    assert.equal(first.muted, true);
    assert.equal(first.paused, true);
    assert.equal(second.muted, false);
    assert.equal(second.paused, false);
    first.dispatchEvent(new Event('ended'));
    first.dispatchEvent(new Event('error'));
    assert.deepEqual(events, []);
    second.dispatchEvent(new Event('ended'));
    assert.deepEqual(events, [{ type: 'ended', generation: 'b' }]);
    player.setVolume(.8);
    assert.equal(second.volume, .8);
    assert.equal(await player.refreshOutput(), 'selected');
    assert.equal(second.muted, false);
    assert.deepEqual(events, [{ type: 'ended', generation: 'b' }]);
    second.dispatchEvent(new Event('error'));
    assert.equal(events.length, 2);
    assert.equal((await command({ id: 'stop', action: 'stop' })).ok, true);
    second.dispatchEvent(new Event('error'));
    assert.equal(events.length, 2);
    assert.equal(second.muted, true);
    assert.equal(second.paused, true);
  } finally {
    if (original) Object.defineProperty(globalThis, 'Audio', original);
    else Reflect.deleteProperty(globalThis, 'Audio');
  }
});

test('bumper keeps its fade and transport during rerouting, then silences on confirmed failure', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  let audio!: FakeAudio, now = 0, available = true;
  const ticks = new Set<() => void>();
  class FakeAudio extends EventTarget {
    src = ''; volume = 1; muted = false; paused = true; sink = 'initial';
    constructor() { super(); audio = this; }
    async setSinkId(id: string) {
      if (!available) throw new Error('No audio output');
      this.sink = id;
    }
    async play() { this.paused = false; }
    pause() { this.paused = true; }
    removeAttribute() { this.src = ''; }
    load() {}
  }
  Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
  try {
    let resolve!: (value: { ok: boolean }) => void;
    const events: string[] = [];
    const player = createBumperPlayer(value => resolve(value), value => events.push(value.type), {
      now: () => now, every(tick) { ticks.add(tick); return () => { ticks.delete(tick); }; },
    });
    const started = new Promise<{ ok: boolean }>(done => { resolve = done; });
    player.handle({ id: 'launch', action: 'start', generation: 'launch', src: 'theme', volume: .8, deviceId: 'default', fadeMs: 1000 });
    assert.equal((await started).ok, true);
    assert.equal(audio.sink, ''); assert.equal(audio.volume, 0); assert.equal(audio.paused, false);
    now = 500; for (const tick of [...ticks]) tick(); assert.equal(audio.volume, .4);
    player.setVolume(.6); assert.equal(audio.volume, .3);
    assert.equal(await player.refreshOutput(), 'system');
    assert.equal(ticks.size, 1); assert.equal(audio.paused, false); assert.equal(audio.muted, false);
    now = 1000; for (const tick of [...ticks]) tick(); assert.equal(audio.volume, .6); assert.equal(ticks.size, 0);
    const next = new Promise<{ ok: boolean }>(done => { resolve = done; });
    player.handle({ id: 'next', action: 'start', generation: 'next', src: 'theme', volume: .8, deviceId: '', fadeMs: 1000 });
    await next; assert.equal(ticks.size, 1);
    available = false;
    assert.equal(await player.refreshOutput(), null);
    assert.equal(ticks.size, 0); assert.equal(audio.muted, true);
    now = 2000; for (const tick of [...ticks]) tick(); assert.equal(audio.volume, 0); assert.equal(audio.muted, true);
    assert.deepEqual(events, ['error']);
  } finally {
    if (original) Object.defineProperty(globalThis, 'Audio', original); else Reflect.deleteProperty(globalThis, 'Audio');
  }
});

test('platforms without sink selection can fall back to the system output', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  let plays = 0;
  class FakeAudio extends EventTarget {
    src = ''; volume = 1; muted = false;
    async play() { plays++; } pause() {} removeAttribute() {} load() {}
  }
  Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
  try {
    let resolve!: (value: { ok: boolean; error?: string }) => void;
    let fallbacks = 0;
    const player = createBumperPlayer(value => resolve(value), () => {}, undefined, () => { fallbacks++; });
    const run = (deviceId: string) => new Promise<{ ok: boolean; error?: string }>(done => { resolve = done; player.handle({ id: deviceId, action: 'start', generation: deviceId, src: 'theme', volume: .5, deviceId }); });
    assert.equal((await run('')).ok, true); assert.equal(plays, 1);
    assert.equal((await run('missing-device')).ok, true);
    assert.equal(plays, 2); assert.equal(fallbacks, 1);
  } finally {
    if (original) Object.defineProperty(globalThis, 'Audio', original); else Reflect.deleteProperty(globalThis, 'Audio');
  }
});

test('stopping mid-track reports the playback position before the acknowledgement', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  let audio!: FakeAudio;
  class FakeAudio extends EventTarget {
    src = ''; volume = 1; muted = false; paused = true; currentTime = 0; ended = false;
    constructor() { super(); audio = this; }
    async setSinkId(_id: string) {}
    async play() { this.paused = false; }
    pause() { this.paused = true; }
    removeAttribute(name: string) { if (name === 'src') this.src = ''; }
    load() {}
  }
  Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
  try {
    const events: { type: string; generation: string; position?: number }[] = [];
    const acks: string[] = [];
    const player = createBumperPlayer(value => acks.push(`${value.id}:${value.ok}`), value => events.push(value));
    player.handle({ id: 'start', action: 'start', generation: 'g', src: 'theme', volume: .5, deviceId: '' });
    await new Promise(resolve => setTimeout(resolve, 0));
    audio.currentTime = 71.5;
    player.handle({ id: 'stop', action: 'stop' });
    // The position is reported synchronously, ahead of the queued stop acknowledgement.
    assert.deepEqual(events, [{ type: 'position', generation: 'g', position: 71.5 }]);
    assert.deepEqual(acks, ['start:true']);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(acks, ['start:true', 'stop:true']);
  } finally {
    if (original) Object.defineProperty(globalThis, 'Audio', original); else Reflect.deleteProperty(globalThis, 'Audio');
  }
});

test('a naturally finished track reports no position when stopped', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  let audio!: FakeAudio;
  class FakeAudio extends EventTarget {
    src = ''; volume = 1; muted = false; paused = true; currentTime = 0; ended = false;
    constructor() { super(); audio = this; }
    async setSinkId(_id: string) {}
    async play() { this.paused = false; }
    pause() { this.paused = true; }
    removeAttribute(name: string) { if (name === 'src') this.src = ''; }
    load() {}
  }
  Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
  try {
    const events: { type: string; generation: string; position?: number }[] = [];
    const player = createBumperPlayer(() => {}, value => events.push(value));
    player.handle({ id: 'start', action: 'start', generation: 'g', src: 'theme', volume: .5, deviceId: '' });
    await new Promise(resolve => setTimeout(resolve, 0));
    audio.ended = true; audio.currentTime = 209;
    player.handle({ id: 'stop', action: 'stop' });
    // Nothing is left to resume, so no position is reported.
    assert.deepEqual(events, []);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(events, []);
  } finally {
    if (original) Object.defineProperty(globalThis, 'Audio', original); else Reflect.deleteProperty(globalThis, 'Audio');
  }
});

test('a start request resumes at the requested position and zero plays from the beginning', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  const elements: FakeAudio[] = [];
  class FakeAudio extends EventTarget {
    src = ''; volume = 1; muted = false; paused = true; currentTime = 0; ended = false;
    constructor() { super(); elements.push(this); }
    async setSinkId(_id: string) {}
    async play() { this.paused = false; }
    pause() { this.paused = true; }
    removeAttribute(name: string) { if (name === 'src') this.src = ''; }
    load() {}
  }
  Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
  try {
    const player = createBumperPlayer(() => {}, () => {});
    player.handle({ id: 'resume', action: 'start', generation: 'g1', src: 'theme', volume: .5, deviceId: '', position: 42 });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(elements[0].src, 'theme');
    assert.equal(elements[0].currentTime, 42);
    player.handle({ id: 'fresh', action: 'start', generation: 'g2', src: 'theme', volume: .5, deviceId: '', position: 0 });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(elements[1].src, 'theme');
    assert.equal(elements[1].currentTime, 0);
  } finally {
    if (original) Object.defineProperty(globalThis, 'Audio', original); else Reflect.deleteProperty(globalThis, 'Audio');
  }
});

/** Drive the player with a controllable clock and record every acknowledgement. */
function fadeHarness() {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  const elements: FakeAudio[] = [];
  class FakeAudio extends EventTarget {
    src = ''; volume = 1; muted = false; paused = true; currentTime = 0; ended = false;
    constructor() { super(); elements.push(this); }
    async setSinkId(_id: string) {}
    async play() { this.paused = false; }
    pause() { this.paused = true; }
    removeAttribute(name: string) { if (name === 'src') this.src = ''; }
    load() {}
  }
  Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
  let now = 0;
  const ticks = new Set<() => void>();
  const acks: { id: string; ok: boolean; error?: string }[] = [];
  const events: { type: string; position?: number }[] = [];
  const player = createBumperPlayer(value => acks.push(value), value => events.push(value), {
    now: () => now, every(tick) { ticks.add(tick); return () => { ticks.delete(tick); }; },
  });
  const tick = (at: number) => { now = at; for (const callback of [...ticks]) callback(); };
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  const run = (request: BumperRequest) => { player.handle(request); return flush(); };
  return { elements, acks, events, ticks, tick, flush, run, restore: () => { if (original) Object.defineProperty(globalThis, 'Audio', original); else Reflect.deleteProperty(globalThis, 'Audio'); } };
}

test('stop fades the bumper out and only acknowledges silence at zero volume', async () => {
  const harness = fadeHarness();
  try {
    await harness.run({ id: 'start', action: 'start', generation: 'g', src: 'theme', volume: .8, deviceId: 'default' });
    const audio = harness.elements.at(-1)!;
    assert.equal(audio.volume, .8);
    await harness.run({ id: 'stop', action: 'stop', fadeOutMs: 1000 });
    // The stop acknowledgement stays pending while the fade runs.
    assert.deepEqual(harness.acks.map(({ id, ok }) => ({ id, ok })), [{ id: 'start', ok: true }]);
    harness.tick(500);
    assert.equal(audio.volume, .4);
    assert.equal(audio.muted, false);
    harness.tick(1000);
    assert.equal(audio.volume, 0);
    await harness.flush();
    assert.equal(audio.muted, true);
    assert.equal(audio.paused, true);
    assert.equal(audio.src, '');
    assert.deepEqual(harness.acks.map(({ id, ok }) => ({ id, ok })), [{ id: 'start', ok: true }, { id: 'stop', ok: true }]);
  } finally { harness.restore(); }
});

test('an immediate stop mutes at once and a new start interrupts a running fade-out', async () => {
  const harness = fadeHarness();
  try {
    await harness.run({ id: 'start', action: 'start', generation: 'g', src: 'theme', volume: .8, deviceId: 'default' });
    const first = harness.elements.at(-1)!;
    await harness.run({ id: 'stop', action: 'stop', immediate: true, fadeOutMs: 1000 });
    assert.equal(first.muted, true);
    assert.equal(first.paused, true);
    assert.deepEqual(harness.acks.map(({ id, ok }) => ({ id, ok })), [{ id: 'start', ok: true }, { id: 'stop', ok: true }]);

    // Start again, begin a fade-out, then replace the track mid-fade.
    await harness.run({ id: 'start-2', action: 'start', generation: 'g2', src: 'theme', volume: .6, deviceId: 'default' });
    const second = harness.elements.at(-1)!;
    await harness.run({ id: 'stop-2', action: 'stop', fadeOutMs: 1000 });
    harness.tick(10);
    assert.equal(second.volume, .594); // fade started descending from .6
    await harness.run({ id: 'start-3', action: 'start', generation: 'g3', src: 'theme', volume: .5, deviceId: 'default' });
    const third = harness.elements.at(-1)!;
    assert.notEqual(third, second);
    assert.equal(second.muted, true);
    assert.equal(third.volume, .5);
    assert.deepEqual(harness.acks.map(({ id, ok }) => ({ id, ok })), [
      { id: 'start', ok: true }, { id: 'stop', ok: true }, { id: 'start-2', ok: true }, { id: 'stop-2', ok: true }, { id: 'start-3', ok: true },
    ]);
    // The interrupted fade must not touch the replacement element.
    harness.tick(1000);
    assert.equal(third.volume, .5);
    assert.equal(third.muted, false);
  } finally { harness.restore(); }
});

test('an interrupted fade-in reports the position, fades from current volume and releases the stop barrier', async () => {
  const h = fadeHarness();
  try {
    await h.run({ id: 'in', action: 'start', generation: 'g', src: 'theme', volume: .8, deviceId: '', fadeMs: 1000 });
    const audio = h.elements[0];
    h.tick(500);
    audio.currentTime = 13;
    await h.run({ id: 'out', action: 'stop', fadeOutMs: 1000 });
    assert.equal(h.ticks.size, 1);
    audio.dispatchEvent(new Event('ended'));
    assert.deepEqual(h.events, [{ type: 'position', generation: 'g', position: 13 }]);
    h.tick(1000);
    assert.equal(audio.volume, .2);
    h.tick(1500);
    await h.flush();
    assert.equal(h.ticks.size, 0);
    assert.deepEqual(h.acks.map(a => a.id), ['in', 'out']);
    assert.ok(audio.paused && audio.muted);
  } finally { h.restore(); }
});
