// Voice: browser-native speech recognition + synthesis, driving the orb.
// Note for the user (also in the README): in Chromium, SpeechRecognition streams
// audio to the browser vendor's speech service, and Brave disables it. Typed input
// always works; nothing here is required.
import { createOrb } from './orb.js';

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const synth = window.speechSynthesis;

export function createVoice({ mirror, canvas, micButtons, speakToggle, labelEl, transcriptEl, hintEl, send, toneEl }) {
  const orb = createOrb(canvas);
  let rec = null, listening = false, speaking = false, thinking = false;
  let ctxAudio = null, analyser = null, stream = null, levelRaf = 0, pulse = 0;
  let speakAlways = localStorage.getItem('obelisk.speak') === '1';
  let expectSpeech = false;                 // set when the user spoke, so the reply is spoken
  const sentenceBuf = new Map();            // message id -> pending text
  const queue = [];

  const supported = !!SR;
  function setState() {
    const s = listening ? 'listening' : speaking ? 'speaking' : thinking ? 'thinking' : 'idle';
    orb.setState(s); mirror?.setState(s);
    const tone = { listening: 'tone-ok', speaking: 'tone-idle', thinking: 'tone-busy', idle: 'tone-idle' }[s];
    toneEl.classList.remove('tone-ok', 'tone-idle', 'tone-busy'); toneEl.classList.add(tone);
    labelEl.textContent = s.toUpperCase();
    micButtons.forEach((b) => b.classList.toggle('live', listening));
  }
  speakToggle.textContent = `VOICE REPLIES: ${speakAlways ? 'ON' : 'OFF'}`;
  speakToggle.onclick = () => { speakAlways = !speakAlways; localStorage.setItem('obelisk.speak', speakAlways ? '1' : '0'); speakToggle.textContent = `VOICE REPLIES: ${speakAlways ? 'ON' : 'OFF'}`; if (!speakAlways) stopSpeaking(); };
  if (!supported) {
    const ua = navigator.userAgent;
    hintEl.hidden = false;
    hintEl.textContent = (!window.isSecureContext ? 'Speech recognition needs HTTPS or localhost; this page is neither. ' : /firefox/i.test(ua) ? 'Firefox has no speech recognition; use Edge or Chrome for the mic. ' : 'Speech recognition is not available in this browser; Edge or Chrome work. ') + 'Typing still works, and replies can still be spoken.';
    micButtons.forEach((b) => { b.disabled = true; });
  }

  // Best installed voice for the UI language. Edge on Windows ships "Natural" neural voices.
  let voice = null;
  function pickVoice() {
    if (!synth) return;
    const base = (navigator.language || 'en-US').split('-')[0].toLowerCase();
    const pool = synth.getVoices().filter((v) => v.lang.toLowerCase().startsWith(base));
    voice = pool.find((v) => /natural|neural/i.test(v.name)) || pool.find((v) => /google|online/i.test(v.name)) || pool.find((v) => v.default) || pool[0] || null;
  }
  synth?.addEventListener?.('voiceschanged', pickVoice); pickVoice();

  // --- mic level for the orb ---
  async function openMic() {
    if (stream) return;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      ctxAudio = new AudioContext(); analyser = ctxAudio.createAnalyser(); analyser.fftSize = 512;
      ctxAudio.createMediaStreamSource(stream).connect(analyser);
    } catch { /* orb falls back to a synthetic level */ }
  }
  function closeMic() { stream?.getTracks().forEach((t) => t.stop()); ctxAudio?.close(); stream = ctxAudio = analyser = null; }
  function levelLoop() {
    const buf = analyser ? new Uint8Array(analyser.fftSize) : null;
    const tick = () => {
      let v = 0;
      if (listening) {
        if (analyser) { analyser.getByteTimeDomainData(buf); let s = 0; for (const x of buf) { const d = (x - 128) / 128; s += d * d; } v = Math.min(1, Math.sqrt(s / buf.length) * 5); }
        else v = 0.25 + Math.random() * 0.1;
      } else if (speaking) { pulse *= 0.9; v = 0.25 + pulse * 0.75; }
      orb.setLevel(v); mirror?.setLevel(v);
      if (listening || speaking) levelRaf = requestAnimationFrame(tick); else { levelRaf = 0; orb.setLevel(0); mirror?.setLevel(0); }
    };
    if (!levelRaf) levelRaf = requestAnimationFrame(tick);
  }

  // --- listening ---
  async function startListening() {
    if (!supported || listening) return;
    stopSpeaking(); // barge-in
    rec = new SR(); rec.lang = navigator.language || 'en-US'; rec.interimResults = true; rec.continuous = false; rec.maxAlternatives = 1;
    let finalText = '';
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) { const r = e.results[i]; if (r.isFinal) finalText += r[0].transcript; else interim += r[0].transcript; }
      transcriptEl.textContent = (finalText + interim).trim();
    };
    rec.onerror = (e) => { if (e.error !== 'no-speech' && e.error !== 'aborted') { hintEl.hidden = false; hintEl.textContent = `Speech recognition error: ${e.error}${e.error === 'network' ? ' (this browser cannot reach its speech service; Brave blocks it, Edge and Chrome work)' : ''}`; } };
    rec.onend = () => {
      listening = false; closeMic();
      const text = finalText.trim();
      if (text) { expectSpeech = true; thinking = true; send(text); }
      setState();
    };
    await openMic();
    listening = true; transcriptEl.textContent = ''; hintEl.hidden = true;
    try { rec.start(); } catch { listening = false; closeMic(); }
    setState(); levelLoop();
  }
  const stopListening = () => { rec?.stop(); };
  const toggleListening = () => (listening ? stopListening() : startListening());
  micButtons.forEach((b) => b.addEventListener('click', toggleListening));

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
  }
  const clean = (s) => s.replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1').replace(/https?:\/\/\S+/g, 'link').replace(/[`*_#>|~]+/g, '').replace(/\s+/g, ' ').trim(); // Markdown and URLs are not read out
  function enqueue(text) { const c = clean(text); if (c) { queue.push(c); pump(); } }
  function stopSpeaking() { queue.length = 0; synth?.cancel(); speaking = false; setState(); }
  const shouldSpeak = () => !!synth && (speakAlways || expectSpeech);

  return {
    supported,
    toggleListening,
    // fed by the event stream
    messageDelta(id, text) {
      if (!shouldSpeak()) return;
      let buf = (sentenceBuf.get(id) || '') + text;
      let m;
      while ((m = /^([\s\S]*?[.!?…])(\s+|$)/.exec(buf)) && m[2]) { enqueue(m[1]); buf = buf.slice(m[0].length); }
      sentenceBuf.set(id, buf);
    },
    messageEnd(id) { const rest = sentenceBuf.get(id); sentenceBuf.delete(id); if (rest && shouldSpeak()) enqueue(rest); },
    setBusy(b) { thinking = b && !listening && !speaking; if (!b) expectSpeech = false; setState(); },
    stopSpeaking,
    // a finished timer: spoken only when voice replies are on (the chime always plays)
    announce(text) { if (synth && speakAlways) enqueue(text); },
  };
}
