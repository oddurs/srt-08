"use strict";

/* ---------- state ---------- */

const state = {
  n: 128,
  arr: [],
  algo: "quick",
  wave: "triangle",
  muted: false,
  running: false,
  done: false,
  gen: null,        // active sort generator
  sweep: null,      // verification sweep generator
  opsPerSec: 400,
  opCarry: 0,
  sweepCarry: 0,
  compares: 0,
  writes: 0,
  elapsed: 0,       // seconds, accumulates only while running
  lastFrame: 0,
  hot: new Map(),   // index -> "c" | "w" | "k" highlights for current frame
  sortedUpTo: -1,   // verification sweep progress
  customLang: "javascript",
  tracing: false,   // custom program running in the worker
  fault: false,     // verification sweep found an unsorted pair
  faultIndex: -1,
  crtT: 0,          // CRT tube warmth: 0 dark .. 1 full raster; blooms on load
};

/* power-on self-test: lamp-test the LCDs, calibrate the meter, then report ready */
const boot = { t: 0, started: false, done: false };

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

/* ---------- audio ---------- */

let audioCtx = null;
let masterGain = null;

function ensureAudio() {
  if (audioCtx) return;
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  masterGain = audioCtx.createGain();
  masterGain.gain.value = 0.5;
  masterGain.connect(audioCtx.destination);
}

function wakeAudio() {
  ensureAudio();
  if (audioCtx.state === "suspended") audioCtx.resume();
}

function freqFor(value) {
  // exponential pitch map: low values hum, high values sing
  return 150 * Math.pow(2, (value / state.n) * 2.6);
}

const PENTATONIC = [0, 2, 4, 7, 9]; // major pentatonic semitones

function pianoFreq(value) {
  // snap to a pentatonic degree across four octaves from A2
  const deg = Math.round((value / state.n) * 20);
  const semis = Math.floor(deg / 5) * 12 + PENTATONIC[deg % 5];
  return 110 * Math.pow(2, semis / 12);
}

function playPiano(value, gain) {
  const t = audioCtx.currentTime;
  const f = pianoFreq(value);
  const env = audioCtx.createGain();
  env.gain.setValueAtTime(0.0001, t);
  env.gain.linearRampToValueAtTime(Math.min(0.2, gain * 1.4), t + 0.003);
  env.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
  env.connect(masterGain);
  // additive strike: sine partials fading up the series, slightly inharmonic top
  for (const [mult, amp] of [[1, 1], [2, 0.4], [3, 0.18], [4.2, 0.06]]) {
    const osc = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    osc.type = "sine";
    osc.frequency.value = f * mult;
    g.gain.value = amp;
    osc.connect(g).connect(env);
    osc.start(t);
    osc.stop(t + 0.35);
  }
}

function playTone(value, { gain = 0.11, dur = 0.075 } = {}) {
  if (state.muted || !audioCtx || audioCtx.state !== "running") return;
  if (state.wave === "piano") {
    playPiano(value, gain);
    return;
  }
  const t = audioCtx.currentTime;
  const osc = audioCtx.createOscillator();
  const env = audioCtx.createGain();
  osc.type = state.wave;
  osc.frequency.value = freqFor(value);
  env.gain.setValueAtTime(0.0001, t);
  env.gain.linearRampToValueAtTime(gain, t + 0.006);
  env.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(env).connect(masterGain);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

/* ---------- array + algorithms ---------- */

function rebuildArray() {
  state.arr = Array.from({ length: state.n }, (_, i) => i + 1);
  shuffleInPlace(state.arr);
}

function shuffleInPlace(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
}

/*
 * Algorithms are generators that mutate `a` directly and yield events:
 *   {t:"c", i, j}  comparison   {t:"s", i, j}  swap
 *   {t:"w", i}     write        {t:"r", i}     read (radix bucketing)
 */

function* bubbleSort(a) {
  for (let end = a.length - 1; end > 0; end--) {
    let swapped = false;
    for (let j = 0; j < end; j++) {
      yield { t: "c", i: j, j: j + 1 };
      if (a[j] > a[j + 1]) {
        [a[j], a[j + 1]] = [a[j + 1], a[j]];
        swapped = true;
        yield { t: "s", i: j, j: j + 1 };
      }
    }
    if (!swapped) return;
  }
}

function* insertionSort(a) {
  for (let i = 1; i < a.length; i++) {
    const key = a[i];
    let j = i - 1;
    while (j >= 0) {
      yield { t: "c", i: j, j: i };
      if (a[j] <= key) break;
      a[j + 1] = a[j];
      yield { t: "w", i: j + 1 };
      j--;
    }
    a[j + 1] = key;
    yield { t: "w", i: j + 1 };
  }
}

function* selectionSort(a) {
  for (let i = 0; i < a.length - 1; i++) {
    let min = i;
    for (let j = i + 1; j < a.length; j++) {
      yield { t: "c", i: j, j: min };
      if (a[j] < a[min]) min = j;
    }
    if (min !== i) {
      [a[i], a[min]] = [a[min], a[i]];
      yield { t: "s", i, j: min };
    }
  }
}

function* shellSort(a) {
  for (let gap = a.length >> 1; gap > 0; gap >>= 1) {
    for (let i = gap; i < a.length; i++) {
      const key = a[i];
      let j = i;
      while (j >= gap) {
        yield { t: "c", i: j - gap, j: i };
        if (a[j - gap] <= key) break;
        a[j] = a[j - gap];
        yield { t: "w", i: j };
        j -= gap;
      }
      a[j] = key;
      yield { t: "w", i: j };
    }
  }
}

function* mergeSort(a, lo = 0, hi = a.length - 1) {
  if (lo >= hi) return;
  const mid = (lo + hi) >> 1;
  yield* mergeSort(a, lo, mid);
  yield* mergeSort(a, mid + 1, hi);
  const tmp = [];
  let i = lo, j = mid + 1;
  while (i <= mid && j <= hi) {
    yield { t: "c", i, j };
    tmp.push(a[i] <= a[j] ? a[i++] : a[j++]);
  }
  while (i <= mid) tmp.push(a[i++]);
  while (j <= hi) tmp.push(a[j++]);
  for (let k = 0; k < tmp.length; k++) {
    a[lo + k] = tmp[k];
    yield { t: "w", i: lo + k };
  }
}

function* quickSort(a, lo = 0, hi = a.length - 1) {
  if (lo >= hi) return;
  const pivot = a[hi];
  let i = lo;
  for (let j = lo; j < hi; j++) {
    yield { t: "c", i: j, j: hi };
    if (a[j] < pivot) {
      [a[i], a[j]] = [a[j], a[i]];
      yield { t: "s", i, j };
      i++;
    }
  }
  [a[i], a[hi]] = [a[hi], a[i]];
  yield { t: "s", i, j: hi };
  yield* quickSort(a, lo, i - 1);
  yield* quickSort(a, i + 1, hi);
}

function* siftDown(a, i, n) {
  for (;;) {
    const l = 2 * i + 1, r = l + 1;
    let m = i;
    if (l < n) {
      yield { t: "c", i: l, j: m };
      if (a[l] > a[m]) m = l;
    }
    if (r < n) {
      yield { t: "c", i: r, j: m };
      if (a[r] > a[m]) m = r;
    }
    if (m === i) return;
    [a[i], a[m]] = [a[m], a[i]];
    yield { t: "s", i, j: m };
    i = m;
  }
}

function* heapSort(a) {
  const n = a.length;
  for (let i = (n >> 1) - 1; i >= 0; i--) yield* siftDown(a, i, n);
  for (let end = n - 1; end > 0; end--) {
    [a[0], a[end]] = [a[end], a[0]];
    yield { t: "s", i: 0, j: end };
    yield* siftDown(a, 0, end);
  }
}

function* radixSort(a) {
  const base = 4;
  let maxDigits = 0;
  for (let m = a.length; m > 0; m = Math.floor(m / base)) maxDigits++;
  let div = 1;
  for (let d = 0; d < maxDigits; d++, div *= base) {
    const buckets = Array.from({ length: base }, () => []);
    for (let i = 0; i < a.length; i++) {
      buckets[Math.floor(a[i] / div) % base].push(a[i]);
      yield { t: "r", i };
    }
    let k = 0;
    for (const bucket of buckets) {
      for (const v of bucket) {
        a[k] = v;
        yield { t: "w", i: k };
        k++;
      }
    }
  }
}

const ALGORITHMS = {
  bubble: bubbleSort,
  insertion: insertionSort,
  selection: selectionSort,
  shell: shellSort,
  merge: mergeSort,
  quick: quickSort,
  heap: heapSort,
  radix: radixSort,
};

function* verifySweep(a) {
  for (let i = 0; i < a.length; i++) yield { t: "k", i };
}

/* ---------- dom ---------- */

const canvas = document.getElementById("scope");
const ctx = canvas.getContext("2d");
const led = document.getElementById("led");
const statusText = document.getElementById("statusText");
const roCompares = document.getElementById("roCompares");
const roWrites = document.getElementById("roWrites");
const roTime = document.getElementById("roTime");
const roN = document.getElementById("roN");
const runBtn = document.getElementById("runBtn");
const shuffleBtn = document.getElementById("shuffleBtn");
const muteBtn = document.getElementById("muteBtn");
const sizeDial = document.getElementById("sizeDial");
const sizeOut = document.getElementById("sizeOut");
const tempoDial = document.getElementById("tempoDial");
const tempoOut = document.getElementById("tempoOut");
const scriptBay = document.getElementById("scriptBay");
const codeInput = document.getElementById("codeInput");
const scriptError = document.getElementById("scriptError");

function setStatus(text, ledState) {
  statusText.textContent = text;
  led.dataset.state = ledState;
}

function setRunning(running) {
  state.running = running;
  runBtn.textContent = running ? "Pause" : "Run";
  runBtn.classList.toggle("is-running", running);
  if (running) setStatus("RUNNING", "running");
  else if (state.fault) setStatus("FAULT", "fault");
  else if (state.done) setStatus("SORTED", "ready");
  else if (state.gen) setStatus("PAUSED", "paused");
  else setStatus("READY", "ready");
}

function resetRun({ keepArray = false } = {}) {
  state.gen = null;
  state.sweep = null;
  state.done = false;
  state.compares = 0;
  state.writes = 0;
  state.elapsed = 0;
  state.opCarry = 0;
  state.sweepCarry = 0;
  state.sortedUpTo = -1;
  state.fault = false;
  state.faultIndex = -1;
  state.hot.clear();
  cancelTrace();
  if (!keepArray) rebuildArray();
  setRunning(false);
}

/* ---------- controls ---------- */

function wireLatchGroup(rowEl, attr, onPick) {
  rowEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".latch");
    if (!btn) return;
    for (const b of rowEl.querySelectorAll(".latch")) b.classList.toggle("is-on", b === btn);
    onPick(btn.dataset[attr]);
  });
  // arrow keys walk the selector like a rotary switch
  rowEl.addEventListener("keydown", (e) => {
    const dir = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
    if (!dir) return;
    e.preventDefault();
    const btns = [...rowEl.querySelectorAll(".latch")];
    const cur = btns.findIndex((b) => b.classList.contains("is-on"));
    const next = btns[(cur + dir + btns.length) % btns.length];
    wakeAudio();
    playMech({ freq: 1500, q: 1.4, gain: 0.5 });
    next.focus();
    next.click();
  });
}

wireLatchGroup(document.getElementById("algoRow"), "algo", (algo) => {
  state.algo = algo;
  scriptBay.hidden = algo !== "custom";
  hideScriptError();
  resetRun({ keepArray: true });
});

wireLatchGroup(document.getElementById("waveRow"), "wave", (wave) => {
  state.wave = wave;
  if (audioCtx) playTone(state.n * 0.6, { gain: 0.09 });
});

/* rotary dials: drag up/right to increase, wheel steps, arrows for keyboard */

function makeDial(el, opts) {
  const { min, max, step, format, onChange } = opts;
  let value = opts.value;

  for (let k = 0; k <= 10; k++) {
    const tick = document.createElement("div");
    tick.className = "dial-tick";
    tick.style.transform = `rotate(${-135 + k * 27}deg)`;
    el.appendChild(tick);
  }
  const face = document.createElement("div");
  face.className = "dial-face";
  const mark = document.createElement("div");
  mark.className = "dial-mark";
  face.appendChild(mark);
  el.appendChild(face);
  el.setAttribute("aria-valuemin", min);
  el.setAttribute("aria-valuemax", max);

  function set(v, fire = true) {
    v = Math.min(max, Math.max(min, Math.round(v / step) * step));
    const changed = v !== value;
    value = v;
    const frac = (v - min) / (max - min);
    el.style.setProperty("--angle", `${-135 + frac * 270}deg`);
    el.setAttribute("aria-valuenow", String(v));
    el.setAttribute("aria-valuetext", format(v));
    if (fire && changed) {
      playTick();
      onChange(v);
    }
  }

  let dragging = false, startX = 0, startY = 0, startVal = 0;
  el.addEventListener("pointerdown", (e) => {
    wakeAudio();
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    startVal = value;
    el.setPointerCapture(e.pointerId);
  });
  el.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const travel = (e.clientX - startX) - (e.clientY - startY);
    const fine = e.shiftKey ? 0.18 : 1; // shift: geared-down vernier adjust
    set(startVal + (travel / 150) * (max - min) * fine);
  });
  el.addEventListener("pointerup", () => { dragging = false; });
  el.addEventListener("pointercancel", () => { dragging = false; });
  el.addEventListener("dblclick", () => set(opts.value)); // factory detent
  el.addEventListener("wheel", (e) => {
    e.preventDefault();
    set(value + (e.deltaY < 0 ? step : -step));
  }, { passive: false });
  el.addEventListener("keydown", (e) => {
    const deltas = {
      ArrowUp: step, ArrowRight: step, ArrowDown: -step, ArrowLeft: -step,
      PageUp: step * 5, PageDown: -step * 5,
    };
    if (e.key in deltas) { e.preventDefault(); set(value + deltas[e.key]); }
    else if (e.key === "Home") { e.preventDefault(); set(min); }
    else if (e.key === "End") { e.preventDefault(); set(max); }
  });

  set(value, false);
  return { set, get value() { return value; } };
}

function tempoFromSlider(v) {
  // log scale 10 .. ~5000 ops/s
  return Math.round(Math.pow(10, 1 + (v / 100) * 2.7));
}

makeDial(sizeDial, {
  min: 16, max: 512, step: 16, value: 128,
  format: (v) => `${v} elements`,
  onChange: (v) => {
    state.n = v;
    sizeOut.textContent = v;
    resetRun();
  },
});

makeDial(tempoDial, {
  min: 0, max: 100, step: 1, value: 55,
  format: (v) => `${tempoFromSlider(v)} ops per second`,
  onChange: (v) => {
    state.opsPerSec = tempoFromSlider(v);
    tempoOut.textContent = `${state.opsPerSec} ops/s`;
  },
});

shuffleBtn.addEventListener("click", () => {
  resetRun();
  playShuffleFlourish();
});

muteBtn.addEventListener("click", () => {
  state.muted = !state.muted;
  muteBtn.setAttribute("aria-pressed", String(state.muted));
  muteBtn.textContent = state.muted ? "Muted" : "Sound on";
});

/* every key and latch clacks like real switchgear */

document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest(".latch, .key")) return;
  wakeAudio();
  playMech({ freq: 1500, q: 1.4, gain: 0.5 });
});

document.addEventListener("pointerup", (e) => {
  if (e.target.closest(".latch, .key")) playMech({ freq: 1050, q: 1.4, gain: 0.3 });
});

/* ---------- signal meter ---------- */

const meterCanvas = document.getElementById("meter");
const meterState = { target: 0, needle: 0, vel: 0 };

function meterKick(value) {
  meterState.target = Math.max(meterState.target, 0.35 + 0.6 * Math.min(1, value / state.n));
}

function stepMeter(dt) {
  meterState.target *= Math.exp(-dt * 5);
  const acc = (meterState.target - meterState.needle) * 140 - meterState.vel * 11;
  meterState.vel += acc * dt;
  meterState.needle = Math.max(0, Math.min(1, meterState.needle + meterState.vel * dt));
}

function drawMeter() {
  const rect = meterCanvas.getBoundingClientRect();
  if (rect.width === 0) return;
  const dpr = window.devicePixelRatio || 1;
  const w = rect.width, h = rect.height;
  if (meterCanvas.width !== Math.round(w * dpr) || meterCanvas.height !== Math.round(h * dpr)) {
    meterCanvas.width = Math.round(w * dpr);
    meterCanvas.height = Math.round(h * dpr);
  }
  const g = meterCanvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);

  // ivory face with a warm lamp pooling from below
  const face = g.createLinearGradient(0, 0, 0, h);
  face.addColorStop(0, "#f7f0dc");
  face.addColorStop(0.55, "#f0e7cb");
  face.addColorStop(1, "#e3d7b4");
  g.fillStyle = face;
  g.fillRect(0, 0, w, h);
  const lamp = g.createRadialGradient(w / 2, h * 1.05, 2, w / 2, h * 1.05, w * 0.55);
  lamp.addColorStop(0, "rgba(255, 196, 110, 0.35)");
  lamp.addColorStop(1, "rgba(255, 196, 110, 0)");
  g.fillStyle = lamp;
  g.fillRect(0, 0, w, h);

  // pivot sits well below the bezel so the needle emerges from the chassis
  const cx = w / 2, cy = h * 2.05, R = h * 1.7;
  const a0 = -Math.PI / 2 - 0.5, a1 = -Math.PI / 2 + 0.5;
  const knee = 0.74; // where the red zone begins

  // scale arcs: black to the knee, red past it
  g.strokeStyle = "#2a261c";
  g.lineWidth = 1;
  g.beginPath();
  g.arc(cx, cy, R, a0, a0 + (a1 - a0) * knee);
  g.stroke();
  g.strokeStyle = "#b3311c";
  g.lineWidth = 2;
  g.beginPath();
  g.arc(cx, cy, R + 0.5, a0 + (a1 - a0) * knee, a1);
  g.stroke();

  // minor ticks
  g.strokeStyle = "#5d5643";
  g.lineWidth = 0.6;
  for (let k = 0; k <= 15; k++) {
    const a = a0 + ((a1 - a0) * k) / 15;
    g.beginPath();
    g.moveTo(cx + Math.cos(a) * (R - 3), cy + Math.sin(a) * (R - 3));
    g.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R);
    g.stroke();
  }

  // major figures
  const marks = [[0, "-20"], [0.2, "-10"], [0.42, "-5"], [0.6, "-3"], [knee, "0"], [1, "+3"]];
  g.font = "600 6px ui-monospace, monospace";
  g.textAlign = "center";
  for (const [f, label] of marks) {
    const a = a0 + (a1 - a0) * f;
    const red = f >= knee;
    g.strokeStyle = red ? "#b3311c" : "#2a261c";
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(cx + Math.cos(a) * (R - 5), cy + Math.sin(a) * (R - 5));
    g.lineTo(cx + Math.cos(a) * (R + 3), cy + Math.sin(a) * (R + 3));
    g.stroke();
    g.fillStyle = red ? "#b3311c" : "#4a4433";
    g.fillText(label, cx + Math.cos(a) * (R + 9), cy + Math.sin(a) * (R + 9) + 2);
  }

  g.fillStyle = "#3f3a2c";
  g.font = "italic 700 9px Georgia, 'Times New Roman', serif";
  g.fillText("VU", cx, h - 4);

  // tapered needle with a cast shadow
  const a = a0 + (a1 - a0) * Math.min(1, Math.max(0, meterState.needle));
  const tipX = cx + Math.cos(a) * (R + 1), tipY = cy + Math.sin(a) * (R + 1);
  const baseX = cx + Math.cos(a) * (R * 0.6), baseY = cy + Math.sin(a) * (R * 0.6);
  const px = Math.cos(a + Math.PI / 2), py = Math.sin(a + Math.PI / 2);
  g.save();
  g.shadowColor = "rgba(30, 22, 8, 0.4)";
  g.shadowBlur = 1.5;
  g.shadowOffsetY = 1.5;
  g.fillStyle = "#1d1a12";
  g.beginPath();
  g.moveTo(baseX + px * 1.4, baseY + py * 1.4);
  g.lineTo(tipX + px * 0.4, tipY + py * 0.4);
  g.lineTo(tipX - px * 0.4, tipY - py * 0.4);
  g.lineTo(baseX - px * 1.4, baseY - py * 1.4);
  g.closePath();
  g.fill();
  g.restore();

  // glass: diagonal glare and the bezel's shadow on the face
  const glare = g.createLinearGradient(0, 0, w * 0.7, h);
  glare.addColorStop(0, "rgba(255,255,255,0.16)");
  glare.addColorStop(0.35, "rgba(255,255,255,0.04)");
  glare.addColorStop(0.55, "rgba(255,255,255,0)");
  g.fillStyle = glare;
  g.fillRect(0, 0, w, h);
  const topShade = g.createLinearGradient(0, 0, 0, 7);
  topShade.addColorStop(0, "rgba(20, 16, 8, 0.28)");
  topShade.addColorStop(1, "rgba(20, 16, 8, 0)");
  g.fillStyle = topShade;
  g.fillRect(0, 0, w, 7);
}

runBtn.addEventListener("click", () => {
  wakeAudio();
  boot.done = true;
  if (state.running) {
    setRunning(false);
    return;
  }
  if (state.tracing) return;
  playMech({ freq: 850, q: 1.8, gain: 0.55 }); // transport relay pulls in
  if (state.done) resetRun(); // sorted already: reshuffle and go again
  if (!state.gen) {
    if (state.algo === "custom") {
      startCustomRun();
      return;
    }
    state.gen = ALGORITHMS[state.algo](state.arr);
  }
  setRunning(true);
});

/* ---------- custom programs ---------- */

const TEMPLATES = {
  javascript: `// Gnome sort — walk up, swap back down when out of order.
// You have: n, compare(i, j) -> -1|0|1, swap(i, j), get(i), set(i, v)
let i = 1;
while (i < n) {
  if (i === 0 || compare(i - 1, i) <= 0) {
    i++;
  } else {
    swap(i - 1, i);
    i--;
  }
}
`,
  python: `# Insertion sort.
# You have: n, compare(i, j) -> -1|0|1, swap(i, j), get(i), set(i, v)
for i in range(1, n):
    j = i
    while j > 0 and compare(j - 1, j) > 0:
        swap(j - 1, j)
        j -= 1
`,
};

function scriptStorageKey(lang) {
  return "srt08.script." + lang;
}

function loadScriptFor(lang) {
  let saved = null;
  try { saved = localStorage.getItem(scriptStorageKey(lang)); } catch { /* storage unavailable */ }
  codeInput.value = saved ?? TEMPLATES[lang];
}

function showScriptError(message) {
  scriptError.textContent = message;
  scriptError.hidden = false;
  setStatus("ERROR", "fault");
}

function hideScriptError() {
  scriptError.hidden = true;
}

wireLatchGroup(document.getElementById("langRow"), "lang", (lang) => {
  state.customLang = lang;
  loadScriptFor(lang);
  hideScriptError();
  state.gen = null;
  setRunning(false);
});

codeInput.addEventListener("input", () => {
  try { localStorage.setItem(scriptStorageKey(state.customLang), codeInput.value); } catch { /* storage unavailable */ }
});

codeInput.addEventListener("keydown", (e) => {
  if (e.key === "Tab") {
    e.preventDefault();
    const { selectionStart: s, selectionEnd: end } = codeInput;
    codeInput.setRangeText("  ", s, end, "end");
    codeInput.dispatchEvent(new Event("input"));
  }
});

let worker = null;
let traceToken = 0;
let traceTimer = 0;

function armTraceTimeout() {
  clearTimeout(traceTimer);
  traceTimer = setTimeout(() => {
    if (worker) worker.terminate();
    worker = null;
    state.tracing = false;
    runBtn.disabled = false;
    showScriptError("Timed out after 15s — likely an infinite loop. The worker was terminated.");
    setRunning(false);
  }, 15000);
}

function cancelTrace() {
  traceToken++;
  clearTimeout(traceTimer);
  state.tracing = false;
  runBtn.disabled = false;
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker("worker.js");
  worker.onmessage = (e) => {
    const msg = e.data;
    if (msg.token !== traceToken) return; // stale run
    if (msg.type === "status") {
      armTraceTimeout(); // pyodide download in progress: extend the clock
      setStatus(msg.text, "running");
      return;
    }
    clearTimeout(traceTimer);
    state.tracing = false;
    runBtn.disabled = false;
    if (msg.type === "error") {
      showScriptError(msg.message);
      return;
    }
    hideScriptError();
    state.gen = tapeGen(msg.events);
    setRunning(true);
  };
  worker.onerror = (e) => {
    clearTimeout(traceTimer);
    state.tracing = false;
    runBtn.disabled = false;
    showScriptError(e.message || "Worker failed to load the program.");
  };
  return worker;
}

function* tapeGen(events) {
  const a = state.arr;
  for (const ev of events) {
    if (ev.t === "s") {
      const tmp = a[ev.i]; a[ev.i] = a[ev.j]; a[ev.j] = tmp;
    } else if (ev.t === "w") {
      a[ev.i] = ev.v;
    }
    yield ev;
  }
}

function startCustomRun() {
  hideScriptError();
  state.tracing = true;
  runBtn.disabled = true;
  traceToken++;
  setStatus("TRACING", "running");
  armTraceTimeout();
  getWorker().postMessage({
    code: codeInput.value,
    lang: state.customLang,
    array: state.arr.slice(),
    token: traceToken,
  });
}

/* mechanical sounds: one shared noise burst, shaped per part */

let noiseBuffer = null;
let lastTickAt = 0;

function playMech({ freq = 3500, q = 1.2, gain = 0.35 } = {}) {
  if (state.muted || !audioCtx || audioCtx.state !== "running") return;
  const t = audioCtx.currentTime;
  if (!noiseBuffer) {
    const len = Math.floor(audioCtx.sampleRate * 0.008);
    noiseBuffer = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
    const d = noiseBuffer.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2);
  }
  const src = audioCtx.createBufferSource();
  src.buffer = noiseBuffer;
  const bp = audioCtx.createBiquadFilter();
  bp.type = "bandpass";
  bp.frequency.value = freq;
  bp.Q.value = q;
  const g = audioCtx.createGain();
  g.gain.value = gain;
  src.connect(bp).connect(g).connect(masterGain);
  src.start(t);
}

function playTick() {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  if (t - lastTickAt < 0.015) return; // ratchet, not machine gun
  lastTickAt = t;
  playMech({ freq: 3500, q: 1.2, gain: 0.35 });
}

function playBuzz() {
  if (state.muted || !audioCtx || audioCtx.state !== "running") return;
  const t = audioCtx.currentTime;
  for (const f of [65, 61]) {
    const osc = audioCtx.createOscillator();
    const env = audioCtx.createGain();
    osc.type = "sawtooth";
    osc.frequency.value = f;
    env.gain.setValueAtTime(0.09, t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
    osc.connect(env).connect(masterGain);
    osc.start(t);
    osc.stop(t + 0.65);
  }
}

function playShuffleFlourish() {
  if (!audioCtx) return;
  for (let k = 0; k < 6; k++) {
    setTimeout(() => playTone(state.arr[Math.floor(Math.random() * state.n)], { gain: 0.07, dur: 0.05 }), k * 30);
  }
}

/* ---------- runner ---------- */

function applyOp(ev) {
  if (ev.t === "c") state.compares++;
  else if (ev.t === "s") state.writes += 2;
  else if (ev.t === "w") state.writes++;
  state.hot.set(ev.i, ev.t);
  if (ev.j !== undefined) state.hot.set(ev.j, ev.t);
  meterKick(state.arr[ev.i]);
}

function step(dt) {
  if (state.gen) {
    state.opCarry += state.opsPerSec * dt;
    let budget = Math.floor(state.opCarry);
    state.opCarry -= budget;
    const audible = budget <= 3; // slow tempos: voice every op
    let lastEv = null;
    while (budget-- > 0) {
      const { value: ev, done } = state.gen.next();
      if (done) {
        state.gen = null;
        state.sweep = verifySweep(state.arr);
        break;
      }
      applyOp(ev);
      lastEv = ev;
      if (audible) playTone(state.arr[ev.i]);
    }
    if (!audible && lastEv) playTone(state.arr[lastEv.i]);
    state.elapsed += dt;
  } else if (state.sweep) {
    // verification sweep: fixed pace, whole array in ~1.2s
    state.sweepCarry += (state.n / 1.2) * dt;
    let budget = Math.floor(state.sweepCarry);
    state.sweepCarry -= budget;
    let lastIdx = -1;
    while (budget-- > 0) {
      const { value: ev, done } = state.sweep.next();
      if (done) {
        state.sweep = null;
        state.done = true;
        setRunning(false);
        return;
      }
      if (ev.i > 0 && state.arr[ev.i] < state.arr[ev.i - 1]) {
        state.sweep = null;
        state.done = true;
        state.fault = true;
        state.faultIndex = ev.i;
        playBuzz();
        setRunning(false);
        return;
      }
      state.sortedUpTo = ev.i;
      lastIdx = ev.i;
    }
    if (lastIdx >= 0) {
      playTone(state.arr[lastIdx], { gain: 0.09, dur: 0.06 });
      meterKick(state.arr[lastIdx]);
    }
  }
}

/* ---------- render ---------- */

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#0d0f0b";
  ctx.fillRect(0, 0, rect.width, rect.height);
}

function drawBars(w, h) {
  const pad = 10;
  const n = state.arr.length;
  const bw = (w - pad * 2) / n;
  const usable = h - pad * 2;

  for (let i = 0; i < n; i++) {
    const v = state.arr[i];
    const bh = Math.max(2, (v / n) * usable);
    const x = pad + i * bw;
    const y = h - pad - bh;
    const role = state.hot.get(i);

    if (i === state.faultIndex) {
      ctx.fillStyle = "#e0503a";
      ctx.shadowColor = "#e0503a";
      ctx.shadowBlur = 12;
    } else if (role === "c") {
      ctx.fillStyle = "#f5f2e8";
      ctx.shadowColor = "#f5f2e8";
      ctx.shadowBlur = 10;
    } else if (role === "s" || role === "w") {
      ctx.fillStyle = "#ff7a2e";
      ctx.shadowColor = "#ff7a2e";
      ctx.shadowBlur = 10;
    } else if (role === "r") {
      ctx.fillStyle = "#ffd489";
      ctx.shadowColor = "#ffd489";
      ctx.shadowBlur = 8;
    } else if (i <= state.sortedUpTo) {
      ctx.fillStyle = "#ffcf7d";
      ctx.shadowColor = "#ffb13d";
      ctx.shadowBlur = 5;
    } else {
      ctx.fillStyle = "#e0a02c";
      ctx.shadowBlur = 0;
    }
    ctx.fillRect(x, y, Math.max(1, bw - Math.min(1, bw * 0.15)), bh);
  }
  ctx.shadowBlur = 0;
}

function drawCenterLine(w, h, widthFrac, intensity) {
  const lw = w * widthFrac;
  ctx.fillStyle = `rgba(255, 231, 186, ${Math.min(1, intensity)})`;
  ctx.shadowColor = "#ffd489";
  ctx.shadowBlur = 24 * intensity;
  ctx.fillRect((w - lw) / 2, h / 2 - 1.5, lw, 3);
  ctx.shadowBlur = 0;
}

function render() {
  const rect = canvas.getBoundingClientRect();
  const w = rect.width, h = rect.height;
  const p = state.crtT;

  if (p <= 0.001) {
    ctx.fillStyle = "#0d0f0b";
    ctx.fillRect(0, 0, w, h);
    state.hot.clear();
    return;
  }

  if (p >= 0.999) {
    // phosphor afterglow: translucent wash instead of a hard clear
    ctx.fillStyle = reducedMotion.matches ? "#0d0f0b" : "rgba(13, 15, 11, 0.38)";
    ctx.fillRect(0, 0, w, h);
    drawBars(w, h);
  } else {
    // tube warming up or collapsing: raster squashes to a line, then a dot
    ctx.fillStyle = "#0d0f0b";
    ctx.fillRect(0, 0, w, h);
    if (p > 0.6) {
      const sy = (p - 0.6) / 0.4;
      ctx.save();
      ctx.translate(0, (h / 2) * (1 - sy));
      ctx.scale(1, sy);
      drawBars(w, h);
      ctx.restore();
      drawCenterLine(w, h, 1, 1 - sy);
    } else if (p > 0.25) {
      drawCenterLine(w, h, (p - 0.25) / 0.35, 1);
    } else {
      const k = p / 0.25;
      ctx.fillStyle = `rgba(255, 231, 186, ${k})`;
      ctx.shadowColor = "#ffd489";
      ctx.shadowBlur = 18 * k;
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, 2.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    }
  }
  state.hot.clear();
}

/* 5x7 dot-matrix display for the readouts */

const LCD_FONT = {
  "0": [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  "1": [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  "2": [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
  "3": [0b11111, 0b00010, 0b00100, 0b00010, 0b00001, 0b10001, 0b01110],
  "4": [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  "5": [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  "6": [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  "7": [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  "8": [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  "9": [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
  ",": [0, 0, 0, 0, 0b00110, 0b00100, 0b01000],
  ".": [0, 0, 0, 0, 0, 0b00110, 0b00110],
  "s": [0, 0, 0b01111, 0b10000, 0b01110, 0b00001, 0b11110],
  " ": [0, 0, 0, 0, 0, 0, 0],
};

const lcdCache = new Map();

function drawLcd(canvas, text) {
  const rect = canvas.getBoundingClientRect();
  const cached = lcdCache.get(canvas);
  if (cached && cached.text === text && cached.w === rect.width) return;
  lcdCache.set(canvas, { text, w: rect.width });
  canvas.setAttribute("aria-label", text);

  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);

  const pitch = rect.height / 7;   // dot pitch from cell height
  const cellW = pitch * 6;         // 5 dots + 1 gap column per glyph
  const cols = Math.max(1, Math.floor(rect.width / cellW));
  const shown = text.length > cols ? text.slice(-cols) : text;
  const start = cols - shown.length; // right-aligned, counter style
  const r = pitch * 0.36;

  for (let c = 0; c < cols; c++) {
    const glyph = LCD_FONT[shown[c - start]] ?? LCD_FONT[" "];
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        const x = c * cellW + (col + 0.5) * pitch;
        const y = (row + 0.5) * pitch;
        if ((glyph[row] >> (4 - col)) & 1) {
          g.fillStyle = "rgba(255, 177, 61, 0.22)";
          g.beginPath(); g.arc(x, y, r * 1.9, 0, Math.PI * 2); g.fill();
          g.fillStyle = "#ffb13d";
        } else {
          g.fillStyle = "#241e10";
        }
        g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
      }
    }
  }
}

function fmtNum(x) {
  return String(x).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function updateReadouts() {
  if (!boot.done && boot.t < 1.5) {
    // lamp test: every segment lit
    const all8 = "888888888888";
    drawLcd(roCompares, all8);
    drawLcd(roWrites, all8);
    drawLcd(roTime, all8);
    drawLcd(roN, all8);
    return;
  }
  drawLcd(roCompares, fmtNum(state.compares));
  drawLcd(roWrites, fmtNum(state.writes));
  drawLcd(roTime, `${state.elapsed.toFixed(1)}s`);
  drawLcd(roN, String(state.n));
}

function frame(now) {
  const dt = Math.min(0.05, (now - state.lastFrame) / 1000 || 0);
  state.lastFrame = now;

  if (reducedMotion.matches) state.crtT = 1;
  else if (state.crtT < 1) state.crtT = Math.min(1, state.crtT + dt / 0.45);

  if (!boot.done) {
    boot.t += dt;
    if (!boot.started) {
      boot.started = true;
      setStatus("SELF TEST", "running");
    }
    // calibration: drive the needle to full scale, then let it fall home
    if (boot.t < 1.1) meterState.target = Math.max(meterState.target, 0.95 * Math.min(1, boot.t / 0.5));
    if (boot.t > 2.2 || reducedMotion.matches) {
      boot.done = true;
      if (!state.running && !state.tracing) setRunning(false);
    }
  }

  if (state.running) step(dt);
  stepMeter(dt);
  render();
  drawMeter();
  updateReadouts();
  requestAnimationFrame(frame);
}

/* ---------- boot ---------- */

window.addEventListener("resize", resizeCanvas);
resizeCanvas();
rebuildArray();
loadScriptFor(state.customLang);
setRunning(false);
requestAnimationFrame(frame);
