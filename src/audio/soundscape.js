/**
 * Hybrid Web Audio API Soundboard Engine for Zyrra Ashram.
 * 30 built-in channels/SFX (procedural offline synthesis + optional ./assets/audio/<id>.mp3)
 * plus up to 10 user-uploaded OPFS music tracks streamed via MediaElementAudioSourceNode.
 */

export const SOUND_CATALOG = [
  // Nature (10)
  { id: 'rain', cat: 'nature', icon: 'cloud-rain', label: 'Rain', defaultVol: 55 },
  { id: 'rain_roof', cat: 'nature', icon: 'home', label: 'Rain on Roof', defaultVol: 50 },
  { id: 'thunder', cat: 'nature', icon: 'cloud-lightning', label: 'Thunder', defaultVol: 35 },
  { id: 'wind', cat: 'nature', icon: 'wind', label: 'Forest Wind', defaultVol: 40 },
  { id: 'river', cat: 'nature', icon: 'waves', label: 'River', defaultVol: 45 },
  { id: 'ocean', cat: 'nature', icon: 'compass', label: 'Ocean', defaultVol: 50 },
  { id: 'crickets', cat: 'nature', icon: 'moon-star', label: 'Crickets', defaultVol: 35 },
  { id: 'frogs', cat: 'nature', icon: 'trees', label: 'Night Pond', defaultVol: 35 },
  { id: 'birds', cat: 'nature', icon: 'feather', label: 'Birds', defaultVol: 40 },
  { id: 'leaves', cat: 'nature', icon: 'leaf', label: 'Rustling Leaves', defaultVol: 40 },
  // Ashram (7)
  { id: 'fire', cat: 'ashram', icon: 'flame', label: 'Hearth Fire', defaultVol: 45 },
  { id: 'fountain', cat: 'ashram', icon: 'droplets', label: 'Fountain', defaultVol: 40 },
  { id: 'om', cat: 'ashram', icon: 'sun', label: 'Om Hum', defaultVol: 35 },
  { id: 'temple', cat: 'ashram', icon: 'bell-dot', label: 'Temple Bells', defaultVol: 40 },
  { id: 'library', cat: 'ashram', icon: 'book-marked', label: 'Study Hall', defaultVol: 35 },
  { id: 'train', cat: 'ashram', icon: 'train-front', label: 'Night Train', defaultVol: 40 },
  { id: 'pages', cat: 'ashram', icon: 'files', label: 'Page Rustle', defaultVol: 35 },
  // Music (7)
  { id: 'pad', cat: 'music', icon: 'music', label: 'Warm Pad', defaultVol: 40 },
  { id: 'tanpura', cat: 'music', icon: 'radio', label: 'Tanpura Drone', defaultVol: 40 },
  { id: 'flute', cat: 'music', icon: 'wind', label: 'Bansuri', defaultVol: 40 },
  { id: 'lofi', cat: 'music', icon: 'piano', label: 'Lo-Fi Keys', defaultVol: 40 },
  { id: 'harp', cat: 'music', icon: 'sparkles', label: 'Harp Plucks', defaultVol: 40 },
  { id: 'chimes', cat: 'music', icon: 'bell-ring', label: 'Wind Chimes', defaultVol: 45 },
  { id: 'binaural', cat: 'music', icon: 'brain', label: 'Alpha 10 Hz', defaultVol: 30 },
  // One-Shot SFX (6)
  { id: 'bowl', cat: 'sfx', icon: 'bell', label: 'Singing Bowl', oneShot: true },
  { id: 'gong', cat: 'sfx', icon: 'circle-dot', label: 'Deep Gong', oneShot: true },
  { id: 'chime', cat: 'sfx', icon: 'sparkle', label: 'Crystal Chime', oneShot: true },
  { id: 'page', cat: 'sfx', icon: 'book-open', label: 'Page Turn', oneShot: true },
  { id: 'wood', cat: 'sfx', icon: 'disc', label: 'Wood Click', oneShot: true },
  { id: 'clap', cat: 'sfx', icon: 'zap', label: 'Thunderclap', oneShot: true },
];

export function createSoundscape() {
  let ctx = null;
  let masterGain = null;
  let masterVol = 0.75;
  const channels = {}; // id -> { gain, procGain, active, vol, scale, custom, ... }
  const timers = [];
  const assetCache = new Map(); // id -> AudioBuffer | null
  const assetPending = new Map(); // id -> Promise<AudioBuffer | null>

  SOUND_CATALOG.filter((s) => !s.oneShot).forEach((s) => {
    channels[s.id] = { gain: null, procGain: null, assetAttached: false, active: false, vol: (s.defaultVol || 40) / 100 };
  });

  function createNoiseBuffer(audioCtx, seconds = 4, brown = true) {
    const length = audioCtx.sampleRate * seconds;
    const buf = audioCtx.createBuffer(1, length, audioCtx.sampleRate);
    const data = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < length; i++) {
      const w = Math.random() * 2 - 1;
      if (brown) {
        data[i] = (last + 0.04 * w) / 1.04;
        last = data[i];
        data[i] *= 2.8;
      } else {
        data[i] = w * 0.5;
      }
    }
    return buf;
  }

  function makeNoiseLoop(buf, filterType, freq, q = 1) {
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const flt = ctx.createBiquadFilter();
    flt.type = filterType;
    flt.frequency.value = freq;
    flt.Q.value = q;
    src.connect(flt);
    src.start();
    return { src, flt };
  }

  async function tryLoadAssetBuffer(id) {
    if (assetCache.has(id)) return assetCache.get(id);
    if (assetPending.has(id)) return assetPending.get(id);
    const p = (async () => {
      try {
        const res = await fetch(`./assets/audio/${id}.mp3`);
        if (!res.ok) {
          assetCache.set(id, null);
          return null;
        }
        const arr = await res.arrayBuffer();
        ensureGraph();
        const buf = await ctx.decodeAudioData(arr);
        assetCache.set(id, buf);
        return buf;
      } catch {
        assetCache.set(id, null);
        return null;
      } finally {
        assetPending.delete(id);
      }
    })();
    assetPending.set(id, p);
    return p;
  }

  function attachAssetLoop(id, buf) {
    const ch = channels[id];
    if (!ctx || !ch || !ch.gain || ch.assetAttached || !buf) return;
    ch.assetAttached = true;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.connect(ch.gain);
    src.start();
    if (ch.procGain) ch.procGain.gain.value = 0;
  }

  function ensureGraph() {
    if (ctx) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    ctx = new AudioCtx();
    masterGain = ctx.createGain();
    masterGain.gain.value = masterVol;
    masterGain.connect(ctx.destination);

    const brownBuf = createNoiseBuffer(ctx, 4, true);
    const whiteBuf = createNoiseBuffer(ctx, 3, false);

    const attach = (id, node, scale = 1) => {
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(masterGain);
      const pg = ctx.createGain();
      pg.gain.value = 1;
      node.connect(pg).connect(g);
      channels[id].gain = g;
      channels[id].procGain = pg;
      channels[id].scale = scale;
    };

    const makeBus = (id, scale = 1) => {
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(masterGain);
      const pg = ctx.createGain();
      pg.gain.value = 1;
      pg.connect(g);
      channels[id].gain = g;
      channels[id].procGain = pg;
      channels[id].scale = scale;
      return pg;
    };

    // --- NATURE (10) ---
    attach('rain', makeNoiseLoop(brownBuf, 'bandpass', 1450, 0.55).flt, 0.6);

    const rrBus = makeBus('rain_roof', 0.55);
    makeNoiseLoop(whiteBuf, 'bandpass', 950, 0.7).flt.connect(rrBus);
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.rain_roof.active || channels.rain_roof.assetAttached) return;
      if (Math.random() > 0.7) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      osc.frequency.value = 1100 + Math.random() * 900;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.exponentialRampToValueAtTime(0.08, now + 0.008);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
      osc.connect(g).connect(rrBus);
      osc.start(now);
      osc.stop(now + 0.07);
    }, 180));

    const th = makeNoiseLoop(brownBuf, 'lowpass', 95, 0.8);
    const thLfo = ctx.createOscillator();
    thLfo.frequency.value = 0.07;
    const thLfoG = ctx.createGain();
    thLfoG.gain.value = 45;
    thLfo.connect(thLfoG).connect(th.flt.frequency);
    thLfo.start();
    attach('thunder', th.flt, 0.95);

    const wi = makeNoiseLoop(brownBuf, 'lowpass', 380, 0.7);
    const wiLfo = ctx.createOscillator();
    wiLfo.frequency.value = 0.12;
    const wiLfoG = ctx.createGain();
    wiLfoG.gain.value = 190;
    wiLfo.connect(wiLfoG).connect(wi.flt.frequency);
    wiLfo.start();
    attach('wind', wi.flt, 0.65);

    attach('river', makeNoiseLoop(whiteBuf, 'bandpass', 720, 0.5).flt, 0.35);

    const oc = makeNoiseLoop(brownBuf, 'lowpass', 320, 0.5);
    const ocLfo = ctx.createOscillator();
    ocLfo.frequency.value = 0.09;
    const ocLfoG = ctx.createGain();
    ocLfoG.gain.value = 210;
    ocLfo.connect(ocLfoG).connect(oc.flt.frequency);
    ocLfo.start();
    attach('ocean', oc.flt, 0.75);

    const crBus = makeBus('crickets', 0.08);
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.crickets.active || channels.crickets.assetAttached) return;
      const now = ctx.currentTime;
      for (let i = 0; i < 3; i++) {
        const osc = ctx.createOscillator();
        osc.frequency.value = 4150 + Math.random() * 180;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, now + i * 0.07);
        g.gain.exponentialRampToValueAtTime(0.35, now + i * 0.07 + 0.015);
        g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.07 + 0.045);
        osc.connect(g).connect(crBus);
        osc.start(now + i * 0.07);
        osc.stop(now + i * 0.07 + 0.05);
      }
    }, 1600));

    const fgBus = makeBus('frogs', 0.14);
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.frogs.active || channels.frogs.assetAttached || Math.random() > 0.65) return;
      const now = ctx.currentTime;
      for (let i = 0; i < 2; i++) {
        const t = now + i * 0.16;
        const osc = ctx.createOscillator();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(220 + Math.random() * 40, t);
        osc.frequency.exponentialRampToValueAtTime(320, t + 0.09);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, t);
        g.gain.exponentialRampToValueAtTime(0.35, t + 0.03);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
        osc.connect(g).connect(fgBus);
        osc.start(t);
        osc.stop(t + 0.13);
      }
    }, 2100));

    const bdBus = makeBus('birds', 0.12);
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.birds.active || channels.birds.assetAttached || Math.random() > 0.55) return;
      const now = ctx.currentTime;
      const base = 1800 + Math.random() * 1400;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(base, now);
      osc.frequency.exponentialRampToValueAtTime(base * 1.35, now + 0.09);
      osc.frequency.exponentialRampToValueAtTime(base * 0.9, now + 0.18);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.exponentialRampToValueAtTime(0.4, now + 0.03);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
      osc.connect(g).connect(bdBus);
      osc.start(now);
      osc.stop(now + 0.22);
    }, 1300));

    const lv = makeNoiseLoop(whiteBuf, 'bandpass', 2400, 1.1);
    const lvLfo = ctx.createOscillator();
    lvLfo.frequency.value = 0.22;
    const lvLfoG = ctx.createGain();
    lvLfoG.gain.value = 900;
    lvLfo.connect(lvLfoG).connect(lv.flt.frequency);
    lvLfo.start();
    attach('leaves', lv.flt, 0.2);

    // --- ASHRAM (7) ---
    const fiBus = makeBus('fire', 0.85);
    makeNoiseLoop(brownBuf, 'lowpass', 190, 0.8).flt.connect(fiBus);
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.fire.active || channels.fire.assetAttached || Math.random() > 0.65) return;
      const now = ctx.currentTime;
      const pop = ctx.createBufferSource();
      pop.buffer = whiteBuf;
      const flt = ctx.createBiquadFilter();
      flt.type = 'highpass';
      flt.frequency.value = 2200;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.08, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.04);
      pop.connect(flt).connect(g).connect(fiBus);
      pop.start(now, Math.random() * 2, 0.045);
    }, 320));

    attach('fountain', makeNoiseLoop(whiteBuf, 'bandpass', 1900, 0.7).flt, 0.22);

    const omBus = ctx.createGain();
    [136.1, 272.2].forEach((f, idx) => {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = f;
      const og = ctx.createGain();
      og.gain.value = idx === 0 ? 0.7 : 0.25;
      o.connect(og).connect(omBus);
      o.start();
    });
    attach('om', omBus, 0.16);

    const tpBus = makeBus('temple', 0.18);
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.temple.active || channels.temple.assetAttached || Math.random() > 0.5) return;
      const now = ctx.currentTime;
      [528, 792, 1056].forEach((f, idx) => {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = f;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, now);
        g.gain.exponentialRampToValueAtTime(idx === 0 ? 0.4 : 0.15, now + 0.015);
        g.gain.exponentialRampToValueAtTime(0.0008, now + 2.8);
        osc.connect(g).connect(tpBus);
        osc.start(now);
        osc.stop(now + 2.9);
      });
    }, 2800));

    attach('library', makeNoiseLoop(brownBuf, 'lowpass', 240, 0.6).flt, 0.45);

    const trBus = makeBus('train', 0.65);
    makeNoiseLoop(brownBuf, 'lowpass', 135, 0.9).flt.connect(trBus);
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.train.active || channels.train.assetAttached) return;
      const now = ctx.currentTime;
      [0, 0.16].forEach((off) => {
        const clack = ctx.createBufferSource();
        clack.buffer = brownBuf;
        const flt = ctx.createBiquadFilter();
        flt.type = 'bandpass';
        flt.frequency.value = 180;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, now + off);
        g.gain.exponentialRampToValueAtTime(0.28, now + off + 0.015);
        g.gain.exponentialRampToValueAtTime(0.001, now + off + 0.09);
        clack.connect(flt).connect(g).connect(trBus);
        clack.start(now + off, Math.random(), 0.1);
      });
    }, 1150));

    const pgBus = makeBus('pages', 0.22);
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.pages.active || channels.pages.assetAttached || Math.random() > 0.55) return;
      const now = ctx.currentTime;
      const src = ctx.createBufferSource();
      src.buffer = whiteBuf;
      const flt = ctx.createBiquadFilter();
      flt.type = 'bandpass';
      flt.frequency.setValueAtTime(2200, now);
      flt.frequency.exponentialRampToValueAtTime(950, now + 0.16);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.exponentialRampToValueAtTime(0.32, now + 0.03);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
      src.connect(flt).connect(g).connect(pgBus);
      src.start(now, Math.random(), 0.2);
    }, 2400));

    // --- MUSIC (7) ---
    const padBus = ctx.createGain();
    [108, 162, 216, 270].forEach((f, idx) => {
      const o = ctx.createOscillator();
      o.type = idx % 2 === 0 ? 'sine' : 'triangle';
      o.frequency.value = f;
      const pg = ctx.createGain();
      pg.gain.value = idx === 0 ? 0.35 : 0.18;
      o.connect(pg).connect(padBus);
      o.start();
    });
    attach('pad', padBus, 0.15);

    const tanBus = ctx.createGain();
    const tanFlt = ctx.createBiquadFilter();
    tanFlt.type = 'lowpass';
    tanFlt.frequency.value = 680;
    [130.81, 196.0, 261.63].forEach((f, idx) => {
      const o = ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = f;
      const tg = ctx.createGain();
      tg.gain.value = idx === 0 ? 0.35 : 0.22;
      o.connect(tg).connect(tanFlt);
      o.start();
    });
    tanFlt.connect(tanBus);
    attach('tanpura', tanBus, 0.12);

    const flBus = makeBus('flute', 0.14);
    const flNotes = [523.25, 587.33, 659.25, 783.99, 880.0];
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.flute.active || channels.flute.assetAttached || Math.random() > 0.65) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = flNotes[Math.floor(Math.random() * flNotes.length)];
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.linearRampToValueAtTime(0.4, now + 0.35);
      g.gain.exponentialRampToValueAtTime(0.001, now + 1.9);
      osc.connect(g).connect(flBus);
      osc.start(now);
      osc.stop(now + 2.0);
    }, 2200));

    const lfBus = makeBus('lofi', 0.13);
    const lfChords = [
      [261.63, 329.63, 392.0, 493.88],
      [220.0, 261.63, 329.63, 392.0],
      [174.61, 220.0, 261.63, 329.63],
    ];
    let lfIdx = 0;
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.lofi.active || channels.lofi.assetAttached) return;
      const now = ctx.currentTime;
      const chord = lfChords[lfIdx++ % lfChords.length];
      chord.forEach((f) => {
        const osc = ctx.createOscillator();
        osc.type = 'triangle';
        osc.frequency.value = f;
        const flt = ctx.createBiquadFilter();
        flt.type = 'lowpass';
        flt.frequency.value = 1050;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, now);
        g.gain.linearRampToValueAtTime(0.22, now + 0.08);
        g.gain.exponentialRampToValueAtTime(0.001, now + 2.3);
        osc.connect(flt).connect(g).connect(lfBus);
        osc.start(now);
        osc.stop(now + 2.4);
      });
    }, 2600));

    const hpBus = makeBus('harp', 0.16);
    const hpNotes = [392.0, 440.0, 523.25, 587.33, 659.25, 783.99];
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.harp.active || channels.harp.assetAttached || Math.random() > 0.7) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = hpNotes[Math.floor(Math.random() * hpNotes.length)];
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.exponentialRampToValueAtTime(0.45, now + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0008, now + 1.4);
      osc.connect(g).connect(hpBus);
      osc.start(now);
      osc.stop(now + 1.5);
    }, 900));

    const chBus = makeBus('chimes', 0.22);
    const pentatonic = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5];
    timers.push(setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !channels.chimes.active || channels.chimes.assetAttached || Math.random() > 0.6) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = pentatonic[Math.floor(Math.random() * pentatonic.length)];
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.exponentialRampToValueAtTime(0.35, now + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0008, now + 2.4);
      osc.connect(g).connect(chBus);
      osc.start(now);
      osc.stop(now + 2.5);
    }, 1400));

    const binBus = ctx.createGain();
    [200, 210].forEach((f) => {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = f;
      const bg = ctx.createGain();
      bg.gain.value = 0.5;
      o.connect(bg).connect(binBus);
      o.start();
    });
    attach('binaural', binBus, 0.09);
  }

  function syncChannelGain(id) {
    const ch = channels[id];
    if (!ctx || !ch) return;
    if (ch.gain) {
      const target = ch.active ? ch.vol * (ch.scale || 1) : 0;
      ch.gain.gain.setTargetAtTime(target, ctx.currentTime, 0.08);
    }
    if (ch.custom && ch.audioEl) {
      if (ch.active) ch.audioEl.play().catch(() => {});
      else ch.audioEl.pause();
    }
  }

  async function ensureCustomAudioAttached(id) {
    const ch = channels[id];
    if (!ch || !ch.custom || ch.audioEl || ch.loading) return;
    ch.loading = true;
    try {
      ensureGraph();
      if (!ch.gain) {
        const g = ctx.createGain();
        g.gain.value = 0;
        g.connect(masterGain);
        ch.gain = g;
      }
      const blob = await ch.blobLoader?.();
      if (!blob || !channels[id]) return;
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.loop = true;
      audio.preload = 'auto';
      const mediaSrc = ctx.createMediaElementSource(audio);
      mediaSrc.connect(ch.gain);
      ch.objectUrl = url;
      ch.audioEl = audio;
      ch.mediaSrc = mediaSrc;
      syncChannelGain(id);
    } finally {
      if (channels[id]) channels[id].loading = false;
    }
  }

  async function resumeIfNeeded() {
    ensureGraph();
    if (ctx.state === 'suspended') await ctx.resume();
  }

  return {
    getState() {
      const out = { master: Math.round(masterVol * 100), channels: {} };
      for (const [id, ch] of Object.entries(channels)) {
        out.channels[id] = { active: ch.active, vol: Math.round(ch.vol * 100) };
      }
      return out;
    },
    registerCustomTrack(id, blobLoader) {
      if (channels[id]) return;
      channels[id] = {
        gain: null,
        active: false,
        vol: 0.65,
        scale: 1,
        custom: true,
        blobLoader,
        audioEl: null,
        mediaSrc: null,
        objectUrl: null,
        loading: false,
      };
    },
    unregisterCustomTrack(id) {
      const ch = channels[id];
      if (!ch) return;
      try { ch.audioEl?.pause(); } catch {}
      if (ch.audioEl) ch.audioEl.src = '';
      try { ch.mediaSrc?.disconnect(); } catch {}
      try { ch.gain?.disconnect(); } catch {}
      if (ch.objectUrl) URL.revokeObjectURL(ch.objectUrl);
      delete channels[id];
    },
    async toggleChannel(id) {
      await resumeIfNeeded();
      const ch = channels[id];
      if (!ch) return false;
      ch.active = !ch.active;
      if (ch.active) {
        if (ch.custom) {
          ensureCustomAudioAttached(id);
        } else if (!ch.assetAttached && !assetCache.has(id)) {
          tryLoadAssetBuffer(id).then((buf) => { if (buf) attachAssetLoop(id, buf); });
        }
      }
      syncChannelGain(id);
      return ch.active;
    },
    async setChannel(id, active, pct) {
      const ch = channels[id];
      if (!ch) return;
      if (active) await resumeIfNeeded();
      ch.active = active;
      if (typeof pct === 'number') ch.vol = Math.max(0, Math.min(1, pct / 100));
      if (ch.active) {
        if (ch.custom) {
          ensureCustomAudioAttached(id);
        } else if (!ch.assetAttached && !assetCache.has(id)) {
          tryLoadAssetBuffer(id).then((buf) => { if (buf) attachAssetLoop(id, buf); });
        }
      }
      syncChannelGain(id);
    },
    setVolume(id, pct) {
      if (id === 'master') {
        masterVol = Math.max(0, Math.min(1, pct / 100));
        if (ctx && masterGain) masterGain.gain.setTargetAtTime(masterVol, ctx.currentTime, 0.05);
        return;
      }
      if (!channels[id]) return;
      channels[id].vol = Math.max(0, Math.min(1, pct / 100));
      syncChannelGain(id);
    },
    stopAll() {
      Object.keys(channels).forEach((id) => {
        channels[id].active = false;
        syncChannelGain(id);
      });
    },
    async playOneShot(id) {
      await resumeIfNeeded();
      const assetBuf = await tryLoadAssetBuffer(id);
      if (assetBuf) {
        const src = ctx.createBufferSource();
        src.buffer = assetBuf;
        src.connect(masterGain);
        src.start();
        return;
      }
      const now = ctx.currentTime;
      if (id === 'bowl') {
        const bg = ctx.createGain();
        bg.gain.setValueAtTime(0.001, now);
        bg.gain.exponentialRampToValueAtTime(0.28, now + 0.04);
        bg.gain.exponentialRampToValueAtTime(0.0008, now + 4.4);
        bg.connect(masterGain);
        [432, 866, 1296].forEach((f, idx) => {
          const osc = ctx.createOscillator();
          osc.type = 'sine';
          osc.frequency.value = f;
          const g = ctx.createGain();
          g.gain.value = idx === 0 ? 0.7 : 0.2 / idx;
          osc.connect(g).connect(bg);
          osc.start(now);
          osc.stop(now + 4.5);
        });
      } else if (id === 'gong') {
        const bg = ctx.createGain();
        bg.gain.setValueAtTime(0.001, now);
        bg.gain.exponentialRampToValueAtTime(0.32, now + 0.08);
        bg.gain.exponentialRampToValueAtTime(0.0008, now + 5.4);
        bg.connect(masterGain);
        [92, 138, 189, 276].forEach((f, idx) => {
          const osc = ctx.createOscillator();
          osc.type = idx % 2 === 0 ? 'sine' : 'triangle';
          osc.frequency.value = f;
          const g = ctx.createGain();
          g.gain.value = 0.45 / (idx + 1);
          osc.connect(g).connect(bg);
          osc.start(now);
          osc.stop(now + 5.5);
        });
      } else if (id === 'chime') {
        const bg = ctx.createGain();
        bg.gain.setValueAtTime(0.001, now);
        bg.gain.exponentialRampToValueAtTime(0.24, now + 0.015);
        bg.gain.exponentialRampToValueAtTime(0.0008, now + 2.5);
        bg.connect(masterGain);
        [1318.5, 2637.0, 3951.1].forEach((f, idx) => {
          const osc = ctx.createOscillator();
          osc.type = 'sine';
          osc.frequency.value = f;
          const g = ctx.createGain();
          g.gain.value = 0.5 / (idx + 1);
          osc.connect(g).connect(bg);
          osc.start(now);
          osc.stop(now + 2.6);
        });
      } else if (id === 'page') {
        const src = ctx.createBufferSource();
        src.buffer = createNoiseBuffer(ctx, 0.25, false);
        const flt = ctx.createBiquadFilter();
        flt.type = 'bandpass';
        flt.frequency.setValueAtTime(2400, now);
        flt.frequency.exponentialRampToValueAtTime(900, now + 0.16);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, now);
        g.gain.exponentialRampToValueAtTime(0.16, now + 0.03);
        g.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
        src.connect(flt).connect(g).connect(masterGain);
        src.start(now);
      } else if (id === 'wood') {
        const osc = ctx.createOscillator();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(680, now);
        osc.frequency.exponentialRampToValueAtTime(280, now + 0.06);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.25, now);
        g.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
        osc.connect(g).connect(masterGain);
        osc.start(now);
        osc.stop(now + 0.09);
      } else if (id === 'clap') {
        const src = ctx.createBufferSource();
        src.buffer = createNoiseBuffer(ctx, 1.8, true);
        const flt = ctx.createBiquadFilter();
        flt.type = 'lowpass';
        flt.frequency.setValueAtTime(420, now);
        flt.frequency.exponentialRampToValueAtTime(75, now + 1.5);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.6, now);
        g.gain.exponentialRampToValueAtTime(0.001, now + 1.6);
        src.connect(flt).connect(g).connect(masterGain);
        src.start(now);
      }
    },
    destroy() {
      timers.forEach(clearInterval);
      Object.keys(channels).forEach((id) => {
        if (channels[id].custom) {
          try { channels[id].audioEl?.pause(); } catch {}
          if (channels[id].objectUrl) URL.revokeObjectURL(channels[id].objectUrl);
        }
      });
      ctx?.close?.();
    },
  };
}
