import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isIOS, joinResults, createListener, createPress, takeSentences, speechErrorHint, isFatal, HOLD_MS } from '../web/ptt.js';

// A stand-in for SpeechRecognition: the test drives its events.
function fakeSR() {
  const made = [];
  const make = () => {
    const r = { started: 0, stopped: 0, aborted: 0, results: [] };
    r.start = () => { r.started++; };
    r.stop = () => { r.stopped++; };
    r.abort = () => { r.aborted++; };
    r.say = (...parts) => { r.results = parts.map(([t, fin]) => ({ 0: { transcript: t }, isFinal: !!fin, length: 1 })); r.onresult?.({ results: r.results }); };
    r.end = () => r.onend?.();
    made.push(r);
    return r;
  };
  return { make, made };
}
function fakeTimers() {
  const timers = new Map(); let n = 0;
  return {
    set: (fn, ms) => { timers.set(++n, { fn, ms }); return n; },
    clear: (id) => timers.delete(id),
    fire() { for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); } },
    get count() { return timers.size; },
  };
}
function listen(opts = {}) {
  const sr = fakeSR(), t = fakeTimers(), done = [], errors = [], texts = [];
  const l = createListener({ makeRecognizer: sr.make, onDone: (x) => done.push(x), onError: (e) => errors.push(e), onText: (x) => texts.push(x), setTimer: t.set, clearTimer: t.clear, ...opts });
  return { l, sr, t, done, errors, texts };
}

test('isIOS spots iPhones and iPads that call themselves a Mac', () => {
  assert.equal(isIOS({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Version/18.2 Mobile/15E148 Safari/604.1' }), true);
  assert.equal(isIOS({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 5 }), true);
  assert.equal(isIOS({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 }), false);
  assert.equal(isIOS({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/131.0', platform: 'Win32' }), false);
  assert.equal(isIOS(), false);
});

test('joinResults appends new phrases and absorbs iOS repeats', () => {
  const r = (...ts) => ts.map((t) => ({ 0: { transcript: t } }));
  assert.equal(joinResults(r('what is', ' the weather')), 'what is the weather');
  assert.equal(joinResults(r('what is', 'what is the weather', 'what is the weather today')), 'what is the weather today');
  assert.equal(joinResults(r('set a timer', 'timer')), 'set a timer');
  assert.equal(joinResults(r('', '  hi  ')), 'hi');
  assert.equal(joinResults([{ transcript: 'plain', isFinal: true }]), 'plain');
  assert.equal(joinResults(null), '');
});

test('hold: release sends what was heard', () => {
  const { l, sr, done, texts } = listen();
  l.start();
  assert.equal(sr.made.length, 1); assert.equal(sr.made[0].started, 1);
  assert.equal(sr.made[0].continuous, true); assert.equal(sr.made[0].interimResults, true);
  sr.made[0].say(['turn on', false]);
  sr.made[0].say(['turn on the lights', false]);
  assert.deepEqual(texts, ['turn on', 'turn on the lights']);
  l.stop();
  assert.equal(sr.made[0].stopped, 1);
  sr.made[0].end();
  assert.deepEqual(done, ['turn on the lights']);
  assert.equal(l.active, false);
});

test('iOS ending a recognition mid-hold restarts it and keeps the earlier words', () => {
  const { l, sr, done } = listen();
  l.start();
  sr.made[0].say(['remind me', true]);
  sr.made[0].end();                      // Safari gave up while the finger is still down
  assert.equal(sr.made.length, 2); assert.equal(sr.made[1].started, 1);
  assert.equal(done.length, 0);
  sr.made[1].say(['to call dad', false]);
  assert.equal(l.text, 'remind me to call dad');
  l.stop(); sr.made[1].end();
  assert.deepEqual(done, ['remind me to call dad']);
});

test('a late event from an old recognizer is ignored', () => {
  const { l, sr, done } = listen();
  l.start(); sr.made[0].say(['first', true]); l.stop(); sr.made[0].end();
  l.start(); sr.made[1].say(['second', false]);
  sr.made[0].say(['stale', true]); sr.made[0].end();
  assert.equal(l.text, 'second');
  assert.deepEqual(done, ['first']);
});

test('restarts stop after a fatal error or the limit', () => {
  const a = listen();
  a.l.start(); a.sr.made[0].onerror({ error: 'service-not-allowed' }); a.sr.made[0].end();
  assert.equal(a.sr.made.length, 1); assert.deepEqual(a.errors, ['service-not-allowed']); assert.deepEqual(a.done, ['']);
  const b = listen({ maxRestarts: 2 });
  b.l.start();
  for (let i = 0; i < 3; i++) b.sr.made[i].end();
  assert.equal(b.sr.made.length, 3); assert.deepEqual(b.done, ['']);
});

test('no-speech and aborted are not shown as errors; abort sends nothing', () => {
  const { l, sr, done, errors } = listen();
  l.start(); sr.made[0].onerror({ error: 'no-speech' }); sr.made[0].say(['never mind', false]);
  l.abort(); assert.equal(sr.made[0].aborted, 1);
  sr.made[0].onerror({ error: 'aborted' }); sr.made[0].end();
  assert.deepEqual(errors, []); assert.deepEqual(done, ['']);
});

test('a recognizer that never reports its end still finishes', () => {
  const { l, sr, t, done } = listen();
  l.start(); sr.made[0].say(['hello', false]); l.stop();
  assert.deepEqual(done, []);
  t.fire();
  assert.deepEqual(done, ['hello']);
});

test('a start that throws reports the error once and finishes', () => {
  const errors = [], done = [];
  const l = createListener({ makeRecognizer: () => ({ start() { const e = new Error('x'); e.name = 'NotAllowedError'; throw e; } }), onError: (e) => errors.push(e), onDone: (x) => done.push(x) });
  l.start();
  assert.deepEqual(errors, ['not-allowed']); assert.deepEqual(done, ['']); assert.equal(l.active, false);
});

test('after a tap, a pause sends; quiet before speaking does not', () => {
  const { l, sr, t, done } = listen();
  l.start(); l.autoEndOnSilence();
  assert.equal(t.count, 0);              // nothing said yet: keep waiting
  sr.made[0].say(['what time is it', false]);
  assert.equal(t.count, 1);
  t.fire();                              // the pause
  assert.equal(sr.made[0].stopped, 1);
  sr.made[0].end();
  assert.deepEqual(done, ['what time is it']);
});

test('press: a hold sends on release, a tap keeps listening until the next tap', () => {
  let clock = 0, listening = false; const log = [];
  const p = createPress({ listening: () => listening, start: () => { listening = true; log.push('start'); }, stop: () => { listening = false; log.push('stop'); }, tapped: () => log.push('tap'), now: () => clock });
  p.down(); clock += HOLD_MS + 200; p.up();
  assert.deepEqual(log, ['start', 'stop']);
  log.length = 0;
  p.down(); clock += 80; p.up();          // tap
  assert.deepEqual(log, ['start', 'tap']); assert.equal(listening, true);
  p.down(); clock += 80; p.up();          // tap again: send
  assert.deepEqual(log, ['start', 'tap', 'stop']); assert.equal(listening, false);
  log.length = 0;
  p.up();                                // a stray up does nothing
  p.down(); p.down();                    // a second down while held does nothing
  assert.deepEqual(log, ['start']);
});

test('takeSentences splits only finished sentences', () => {
  assert.deepEqual(takeSentences('It is 3 PM. The timer is set! And'), { sentences: ['It is 3 PM.', 'The timer is set!'], rest: 'And' });
  assert.deepEqual(takeSentences('Version 1.5 is out'), { sentences: [], rest: 'Version 1.5 is out' });
  assert.deepEqual(takeSentences('Done.'), { sentences: [], rest: 'Done.' }); // may still continue
});

test('speech error hints point iPhone users at the right setting', () => {
  assert.match(speechErrorHint('service-not-allowed', { ios: true }), /Enable Dictation/);
  assert.match(speechErrorHint('not-allowed', { ios: true }), /Website Settings > Microphone/);
  assert.match(speechErrorHint('network'), /network/);
  assert.match(speechErrorHint('weird'), /weird/);
  assert.equal(isFatal('not-allowed'), true); assert.equal(isFatal('no-speech'), false);
});
