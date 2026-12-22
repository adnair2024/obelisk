// Voice: browser-native speech recognition + synthesis, driving the orb.
// Hold a mic button to talk and let go to send; or tap it, speak, and pause (or tap again).
// Note for the user (also in the README): in Chromium, SpeechRecognition streams audio to the
// browser vendor's speech service, and Brave disables it. On iPhone it is Apple's dictation.
// Typed input always works; nothing here is required.
import { createOrb } from './orb.js';
import { createListener, createPress, isIOS, speechErrorHint, takeSentences, MAX_SPOKEN_SENTENCES } from './ptt.js';

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const synth = window.speechSynthesis;
const IOS = isIOS(navigator);

// live (optional, phones): { el, state, text, button } - a strip above the tab bar and its TALK button
export function createVoice({ mirror, canvas, micButtons, speakToggle, labelEl, transcriptEl, hintEl, send, toneEl, live }) {
  const orb = createOrb(canvas);
  let listening = false, speaking = false, thinking = false;
  let ctxAudio = null, analyser = null, stream = null, levelRaf = 0, pulse = 0;
  let speakAlways = localStorage.getItem('obelisk.speak') === '1';
  let expectSpeech = false;                 // set when the user spoke, so the reply is spoken
  const sentenceBuf = new Map();            // message id -> pending text
  const toSpeak = new Map();                // message id -> sentences it may still speak
  const queue = [];

  const supported = !!SR;
  let liveTimer = 0;
  function showLive(text) {
    if (!live) return;
    clearTimeout(liveTimer);
    if (text !== undefined) live.text.textContent = text;
    live.el.hidden = false;
  }
  function hideLive(after = 0) { if (live) { clearTimeout(liveTimer); liveTimer = setTimeout(() => { live.el.hidden = true; }, after); } }

  function setState() {
    const s = listening ? 'listening' : speaking ? 'speaking' : thinking ? 'thinking' : 'idle';
    orb.setState(s); mirror?.setState(s);
    const tone = { listening: 'tone-ok', speaking: 'tone-idle', thinking: 'tone-busy', idle: 'tone-idle' }[s];
    toneEl.classList.remove('tone-ok', 'tone-idle', 'tone-busy'); toneEl.classList.add(tone);
    labelEl.textContent = s.toUpperCase();
    micButtons.forEach((b) => b.classList.toggle('live', listening));
    if (live) {
      live.button?.classList.toggle('live', listening);
      live.el.dataset.state = s;
      live.state.textContent = { listening: 'LISTENING', thinking: 'THINKING', speaking: 'SPEAKING \u00b7 TAP TO STOP', idle: '' }[s];
      if (s === 'idle') hideLive(2500);
      else if (s === 'listening' || speaking || expectSpeech) showLive();
    }
  }
  speakToggle.textContent = `VOICE REPLIES: ${speakAlways ? 'ON' : 'OFF'}`;
  speakToggle.onclick = () => { speakAlways = !speakAlways; localStorage.setItem('obelisk.speak', speakAlways ? '1' : '0'); speakToggle.textContent = `VOICE REPLIES: ${speakAlways ? 'ON' : 'OFF'}`; if (!speakAlways) stopSpeaking(); };
  function hint(text) {
    hintEl.hidden = !text; hintEl.textContent = text || '';
    if (text && live) { showLive(text); live.state.textContent = 'VOICE'; hideLive(7000); }
  }
  const unsupportedHint = () => (!window.isSecureContext ? 'Speech recognition needs HTTPS or localhost; this page is neither. '
    : IOS ? 'Speech recognition isn\u2019t available here. On iPhone, open the link in Safari and turn on Dictation (Settings > General > Keyboard). '
    : /firefox/i.test(navigator.userAgent) ? 'Firefox has no speech recognition; use Edge or Chrome for the mic. '
    : 'Speech recognition is not available in this browser; Edge or Chrome work. ') + 'Typing still works, and replies can still be spoken.';
  if (!supported) { hintEl.hidden = false; hintEl.textContent = unsupportedHint(); }

  // Best installed voice for the UI language. Edge on Windows ships "Natural" neural voices;
  // iOS has "Enhanced"/"Premium" ones once downloaded in Settings > Accessibility > Spoken Content.
  let voice = null;
  function pickVoice() {
    if (!synth) return;
    const norm = (l) => l.toLowerCase().replace('_', '-');
    const lang = norm(navigator.language || 'en-US'), base = lang.split('-')[0];
    const pool = synth.getVoices().filter((v) => norm(v.lang).startsWith(base));
    const local = pool.filter((v) => norm(v.lang) === lang);
    const best = (p) => p.find((v) => /natural|neural|premium|enhanced/i.test(v.name)) || p.find((v) => /google|online/i.test(v.name)) || p.find((v) => v.default);
    voice = best(local) || best(pool) || local[0] || pool[0] || null;
  }
  synth?.addEventListener?.('voiceschanged', pickVoice); pickVoice();

  // iOS lets a page speak only after it has spoken from a tap: say nothing once, on the first press.
  let unlocked = false;
  function unlockSpeech() {
    if (!synth || unlocked) return;
    unlocked = true;
    try { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; synth.speak(u); synth.resume?.(); } catch { /* fine */ }
  }

  // --- mic level for the orb ---
  // Not on iOS: a second capture of the mic makes Safari's recognition fail, and it can leave spoken
  // replies on the quiet earpiece route. The orb uses a synthetic level there.
  async function openMic() {
    if (stream || IOS || !navigator.mediaDevices?.getUserMedia) return;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      if (!listening) { closeMic(); return; } // released before the mic opened
      ctxAudio = new AudioContext(); analyser = ctxAudio.createAnalyser(); analyser.fftSize = 512;
      ctxAudio.createMediaStreamSource(stream).connect(analyser);
    } catch { /* orb falls back to a synthetic level */ }
  }
  function closeMic() { stream?.getTracks().forEach((t) => t.stop()); ctxAudio?.close(); stream = ctxAudio = analyser = null; }
  function levelLoop() {
    const tick = () => {
      let v = 0;
      if (listening) {
        if (analyser) { const buf = new Uint8Array(analyser.fftSize); analyser.getByteTimeDomainData(buf); let s = 0; for (const x of buf) { const d = (x - 128) / 128; s += d * d; } v = Math.min(1, Math.sqrt(s / buf.length) * 5); }
        else v = 0.25 + Math.random() * 0.1;
      } else if (speaking) { pulse *= 0.9; v = 0.25 + pulse * 0.75; }
      orb.setLevel(v); mirror?.setLevel(v);
      if (listening || speaking) levelRaf = requestAnimationFrame(tick); else { levelRaf = 0; orb.setLevel(0); mirror?.setLevel(0); }
    };
    if (!levelRaf) levelRaf = requestAnimationFrame(tick);
  }

  // --- listening ---
  const listener = supported ? createListener({
    makeRecognizer: () => new SR(),
    lang: navigator.language || 'en-US',
    onText: (t) => { transcriptEl.textContent = t; showLive(t); },
    onError: (err) => hint(speechErrorHint(err, { ios: IOS })),
    onDone: (text) => {
      listening = false; closeMic();
      if (text) { expectSpeech = true; thinking = true; transcriptEl.textContent = text; showLive(text); send(text); }
      setState();
    },
  }) : null;

  function startListening() {
    if (!listener || listening) return;
    stopSpeaking(); // barge-in
    listening = true; transcriptEl.textContent = ''; hint('');
    showLive('');
    listener.start();
    if (listening) { openMic(); setState(); levelLoop(); } // a recognizer that failed to start has already finished
  }
  const stopListening = () => listener?.stop();
  const toggleListening = () => { if (listening) stopListening(); else { startListening(); listener?.autoEndOnSilence(); } };

  // Hold to talk, let go to send. A quick tap starts listening and a pause (or another tap) sends.
  const press = createPress({
    listening: () => listening,
    start: startListening,
    stop: stopListening,
    tapped: () => listener?.autoEndOnSilence(),
  });
  function wire(b) {
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();                       // no focus scroll, text selection or iOS callout
      if (!supported) { hint(unsupportedHint()); return; }
      unlockSpeech();
      try { b.setPointerCapture(e.pointerId); } catch { /* fine */ }
      press.down();
    });
    const up = () => press.up();
    b.addEventListener('pointerup', up);
    b.addEventListener('pointercancel', up);
    b.addEventListener('lostpointercapture', up);
    b.addEventListener('contextmenu', (e) => e.preventDefault());
    // keyboard (Enter/Space) and screen readers click with no pointer: toggle
    b.addEventListener('click', (e) => { if (e.detail === 0 && supported) { unlockSpeech(); toggleListening(); } });
  }
  micButtons.forEach(wire);
  if (live?.button) wire(live.button);
  live?.el.addEventListener('click', () => { if (speaking || queue.length) stopSpeaking(); });

  // --- speaking (sentence by sentence as the reply streams in) ---
  function pump() {
    if (!synth || speaking || !queue.length) return;
    const u = new SpeechSynthesisUtterance(queue.shift());
    if (voice) { u.voice = voice; u.lang = voice.lang; }
    u.onstart = () => { speaking = true; setState(); levelLoop(); };
    u.onboundary = () => { pulse = 1; };
    const done = () => { speaking = false; if (queue.length) pump(); else setState(); };
    u.onend = done; u.onerror = done;
    synth.speak(u);
    synth.resume?.();                         // iOS can leave synthesis paused
  }
  const clean = (s) => s.replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1').replace(/https?:\/\/\S+/g, 'link').replace(/[`*_#>|~]+/g, '').replace(/\s+/g, ' ').trim(); // Markdown and URLs are not read out
  function enqueue(text) { const c = clean(text); if (c) { queue.push(c); pump(); } }
  function stopSpeaking() { queue.length = 0; toSpeak.clear(); sentenceBuf.clear(); synth?.cancel(); speaking = false; setState(); }
  function say(id, sentences) {
    let left = toSpeak.get(id) ?? 0;
    for (const s of sentences) { if (left <= 0) break; if (clean(s)) { enqueue(s); left--; } }
    toSpeak.set(id, left);
  }

  return {
    supported,
    toggleListening,
    // Fed by the event stream. Whether a reply is spoken is decided when it starts, so the end of
    // the turn (status idle) arriving before its last words doesn't cut it off.
    messageStart(id) {
      if (!synth || !(speakAlways || expectSpeech)) return;
      toSpeak.set(id, speakAlways ? Infinity : MAX_SPOKEN_SENTENCES); // a spoken question gets a short spoken answer
      sentenceBuf.set(id, '');
    },
    messageDelta(id, text) {
      if (!toSpeak.has(id)) return;
      const { sentences, rest } = takeSentences((sentenceBuf.get(id) || '') + text);
      sentenceBuf.set(id, rest);
      say(id, sentences);
    },
    messageEnd(id) {
      if (!toSpeak.has(id)) return;
      const rest = sentenceBuf.get(id); sentenceBuf.delete(id);
      if (rest) say(id, [rest]);
      toSpeak.delete(id);
    },
    setBusy(b) { thinking = b && !listening && !speaking; if (!b) expectSpeech = false; setState(); },
    stopSpeaking,
    // a finished timer: spoken only when voice replies are on (the chime always plays)
    announce(text) { if (synth && speakAlways) enqueue(text); },
  };
}
