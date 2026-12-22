// Push-to-talk logic with no DOM or browser globals, so it can be unit-tested in node.
// voice.js wires it to the buttons, the browser's SpeechRecognition and speechSynthesis.

export const HOLD_MS = 300;            // a press at least this long is a hold: release sends
export const SILENCE_MS = 1600;        // after a tap, this much quiet (once you've said something) sends
export const MAX_RESTARTS = 8;         // iOS can end a recognition mid-hold; restart it this many times
export const MAX_SPOKEN_SENTENCES = 3; // a reply to speech is read out up to this many sentences

// iPhone, iPod, and iPads that report themselves as a Mac.
export function isIOS({ userAgent = '', platform = '', maxTouchPoints = 0 } = {}) {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return true;
  return /Mac/i.test(platform || userAgent) && maxTouchPoints > 1;
}

// Builds one transcript from a SpeechRecognitionResultList (or plain [{ transcript, isFinal }]).
// iOS Safari can repeat earlier text in later results in continuous mode, so a result that
// already starts with what we have replaces it instead of being appended.
export function joinResults(results) {
  let text = '';
  const list = results ? Array.from({ length: results.length }, (_, i) => results[i]) : [];
  for (const r of list) {
    const t = String((r && (r[0]?.transcript ?? r.transcript)) || '').trim();
    if (!t) continue;
    const a = text.toLowerCase(), b = t.toLowerCase();
    if (!text || b.startsWith(a)) text = t;
    else if (a.endsWith(b)) continue;
    else text = `${text} ${t}`;
  }
  return text.replace(/\s+/g, ' ').trim();
}

const FATAL = new Set(['not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported', 'network']);
export const isFatal = (error) => FATAL.has(error);

export function speechErrorHint(error, { ios = false } = {}) {
  switch (error) {
    case 'not-allowed':
      return ios ? 'The microphone is blocked for this site. In Safari, tap aA > Website Settings > Microphone > Allow, then try again.'
        : 'The microphone is blocked for this site. Allow it in the browser\u2019s site settings, then try again.';
    case 'service-not-allowed':
      return ios ? 'Speech recognition is off. On the iPhone, turn on Settings > General > Keyboard > Enable Dictation, and allow Speech Recognition for Safari under Settings > Privacy & Security.'
        : 'This browser won\u2019t let the page use speech recognition. Edge and Chrome work.';
    case 'audio-capture': return 'No microphone is available. Another app may be using it.';
    case 'network': return 'Speech recognition error: network (this browser cannot reach its speech service; Brave blocks it, Edge and Chrome work).';
    case 'language-not-supported': return 'Speech recognition doesn\u2019t support this device\u2019s language.';
    default: return `Speech recognition error: ${error}`;
  }
}

// One listening session. makeRecognizer() returns a fresh SpeechRecognition-like object.
// Text from recognitions that iOS ended early is kept, and the next one continues it.
export function createListener({ makeRecognizer, lang = 'en-US', onText = () => {}, onDone = () => {}, onError = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout, silenceMs = SILENCE_MS, maxRestarts = MAX_RESTARTS }) {
  let rec = null, active = false, ending = false, discard = false, autoEnd = false;
  let kept = '', current = '', restarts = 0, fatal = false, silenceTimer = null;
  const text = () => [kept, current].filter(Boolean).join(' ').trim();
  const clearSilence = () => { if (silenceTimer) { clearTimer(silenceTimer); silenceTimer = null; } };
  const armSilence = () => { clearSilence(); if (autoEnd && text()) silenceTimer = setTimer(() => stop(), silenceMs); };

  function open() {
    const r = rec = makeRecognizer();
    r.lang = lang; r.interimResults = true; r.continuous = true; r.maxAlternatives = 1;
    current = '';
    // a recognizer from an earlier session or an earlier restart can still fire late: ignore it
    r.onresult = (e) => { if (rec !== r) return; current = joinResults(e.results); onText(text()); armSilence(); };
    r.onerror = (e) => {
      if (rec !== r) return;
      const err = e?.error || 'unknown';
      if (err === 'no-speech' || err === 'aborted') return;
      if (isFatal(err)) fatal = true;
      if (restarts && err === 'not-allowed') return; // a restart outside the press was refused: just send what we have
      onError(err);
    };
    r.onend = () => {
      if (rec !== r) return;
      kept = text(); current = '';
      if (active && !ending && !fatal && restarts < maxRestarts) { restarts++; open(); return; } // iOS stopped early
      finish();
    };
    try { r.start(); } catch (err) {
      fatal = true;
      if (!restarts) onError(err?.name === 'NotAllowedError' ? 'not-allowed' : 'start-failed');
      finish();
    }
  }
  function finish() {
    if (!active) return;
    const heard = text();                   // includes words still pending if the recognizer never ended
    active = false; clearSilence(); rec = null; kept = heard; current = '';
    onDone(discard ? '' : heard);
  }
  // If a recognizer never reports its end (seen on iOS), finish anyway with what was heard.
  const guard = () => { const r = rec; setTimer(() => { if (active && ending && rec === r) finish(); }, 2500); };
  function stop() { if (!active || ending) return; ending = true; clearSilence(); try { rec?.stop(); guard(); } catch { finish(); } }

  return {
    start() { if (active) return; active = true; ending = discard = fatal = autoEnd = false; kept = current = ''; restarts = 0; open(); },
    stop,                                     // send what was heard
    abort() { if (!active) return; discard = true; ending = true; clearSilence(); try { rec?.abort(); guard(); } catch { finish(); } },
    autoEndOnSilence() { autoEnd = true; armSilence(); }, // a tap: send after a pause
    get active() { return active; },
    get text() { return text(); },
  };
}

// Hold to talk, or tap to start and tap (or pause) to send. One press = down() then up().
export function createPress({ listening, start, stop, tapped = () => {}, now = () => Date.now(), holdMs = HOLD_MS }) {
  let downAt = 0, pressing = false;
  return {
    down() {
      if (pressing) return;
      if (listening()) { pressing = false; stop(); return; } // second tap, or a press during a tap session
      pressing = true; downAt = now(); start();
    },
    up() {
      if (!pressing) return;
      pressing = false;
      if (now() - downAt < holdMs) tapped(); // a tap: keep listening until a tap or a pause
      else stop();                            // a hold: release sends
    },
    get pressing() { return pressing; },
  };
}

// Splits streamed text into whole sentences and the unfinished rest.
export function takeSentences(buf) {
  const sentences = []; let m;
  while ((m = /^([\s\S]*?[.!?\u2026])(\s+|$)/.exec(buf)) && m[2]) { sentences.push(m[1]); buf = buf.slice(m[0].length); }
  return { sentences, rest: buf };
}
