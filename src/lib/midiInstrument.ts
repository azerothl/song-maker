/**
 * Built-in offline software instrument (Web Audio).
 * Synthesized timbres by default, with optional user-selected SF2 (#329).
 */

import { pickSf2Zone, type Sf2Bank } from "./sf2Bank";

export type InstrumentProgram =
  | "piano"
  | "epiano"
  | "organ"
  | "bass"
  | "strings"
  | "lead"
  | "pad"
  | "pluck"
  | "drums";

export const INSTRUMENT_PROGRAMS: InstrumentProgram[] = [
  "piano",
  "epiano",
  "organ",
  "bass",
  "strings",
  "lead",
  "pad",
  "pluck",
  "drums",
];

export type SoftSynthOptions = {
  /** Lookahead / scheduling latency in seconds. */
  latencySec?: number;
  /** Share the Studio transport context so MIDI notes stay synchronized with audio. */
  context?: AudioContext | OfflineAudioContext;
  /** Route an instrument into the track's mix node instead of the device directly. */
  destination?: AudioNode;
};

type Voice = {
  osc: OscillatorNode[];
  source: AudioBufferSourceNode | null;
  gain: GainNode;
  filter: BiquadFilterNode | null;
  release?: number;
};

type TonalPreset = {
  harmonics: number[];
  attack: number;
  decay: number;
  sustain: number;
  release: number;
  brightness: number;
  detune?: number;
};

const TONAL_PRESETS: Record<Exclude<InstrumentProgram, "drums">, TonalPreset> = {
  piano: { harmonics: [1, .52, .26, .15, .12, .06], attack: .005, decay: .26, sustain: .11, release: .15, brightness: 4.5, detune: 2 },
  epiano: { harmonics: [1, .09, .24, .04, .025, .04, .08], attack: .008, decay: .34, sustain: .22, release: .16, brightness: 5, detune: 3 },
  organ: { harmonics: [1, .37, .23, .13, 0, .08, 0, .04], attack: .014, decay: .08, sustain: .9, release: .075, brightness: 8 },
  bass: { harmonics: [1, .55, .24, .09, .04], attack: .009, decay: .17, sustain: .62, release: .10, brightness: 4 },
  strings: { harmonics: [1, .66, .32, .21, .16, .12, .09, .07], attack: .075, decay: .24, sustain: .81, release: .18, brightness: 7, detune: 7 },
  lead: { harmonics: [1, .28, .36, .12, .18, .08, .10], attack: .014, decay: .12, sustain: .74, release: .105, brightness: 8, detune: 4 },
  pad: { harmonics: [1, .17, .14, .04, .06], attack: .11, decay: .33, sustain: .88, release: .18, brightness: 5, detune: 11 },
  pluck: { harmonics: [1, .32, .22, .04, .14, .10, .07], attack: .003, decay: .12, sustain: .025, release: .10, brightness: 5.5 },
};

const contextWaves = new WeakMap<BaseAudioContext, Map<TonalPreset, PeriodicWave>>();

function waveForPreset(ctx: BaseAudioContext, preset: TonalPreset): PeriodicWave {
  let waves = contextWaves.get(ctx);
  if (!waves) {
    waves = new Map();
    contextWaves.set(ctx, waves);
  }
  const cached = waves.get(preset);
  if (cached) return cached;
  const imaginary = Float32Array.of(0, ...preset.harmonics);
  const wave = ctx.createPeriodicWave(new Float32Array(imaginary.length), imaginary);
  waves.set(preset, wave);
  return wave;
}

function midiToHz(pitch: number): number {
  return 440 * 2 ** ((pitch - 69) / 12);
}

function dbToLinear(db: number): number {
  return 10 ** (db / 20);
}

export class SoftSynth {
  private ctx: AudioContext | OfflineAudioContext | null = null;
  private master: GainNode | null = null;
  private voices = new Map<number, Voice>();
  private scheduledVoices = new Set<Voice>();

  private registerVoice(pitch: number, voice: Voice) {
    this.voices.set(pitch, voice);
    this.scheduledVoices.add(voice);
    const source = voice.source ?? voice.osc[0];
    if (source) source.onended = () => {
      this.scheduledVoices.delete(voice);
      if (this.voices.get(pitch) === voice) this.voices.delete(pitch);
      voice.gain.disconnect();
      voice.filter?.disconnect();
    };
  }
  private program: InstrumentProgram = "piano";
  private gainDb = 0;
  private muted = false;
  private soloed = false;
  /** When any track is soloed elsewhere, callers set this. */
  private soloGate = true;
  private latencySec: number;
  private ownsContext: boolean;
  private destination: AudioNode | null;
  private sf2: Sf2Bank | null = null;
  private sf2Preset = 0;

  constructor(options?: SoftSynthOptions) {
    this.latencySec = Math.max(0, options?.latencySec ?? 0.02);
    this.ctx = options?.context ?? null;
    this.ownsContext = !options?.context;
    this.destination = options?.destination ?? null;
  }

  async ensureContext(): Promise<AudioContext | OfflineAudioContext> {
    if (!this.ctx) {
      this.ctx = new AudioContext();
    }
    if (!this.master) {
      this.master = this.ctx.createGain();
      this.master.gain.value = this.effectiveGain();
      this.master.connect(this.destination ?? this.ctx.destination);
    }
    if (this.ctx.state === "suspended" && !("startRendering" in this.ctx)) {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  getContext(): AudioContext | OfflineAudioContext | null {
    return this.ctx;
  }

  getCurrentTime(): number {
    return this.ctx?.currentTime ?? 0;
  }

  setLatencyMs(ms: number) {
    this.latencySec = Math.max(0, ms / 1000);
  }

  getLatencyMs(): number {
    return Math.round(this.latencySec * 1000);
  }

  setProgram(program: InstrumentProgram) {
    this.program = program;
  }

  getProgram(): InstrumentProgram {
    return this.program;
  }

  setSf2Bank(bank: Sf2Bank | null) {
    this.sf2 = bank;
    this.sf2Preset = 0;
  }

  getSf2Bank(): Sf2Bank | null {
    return this.sf2;
  }

  setSf2Preset(index: number) {
    if (!this.sf2) {
      this.sf2Preset = 0;
      return;
    }
    this.sf2Preset = Math.max(0, Math.min(this.sf2.presets.length - 1, index));
  }

  getSf2Preset(): number {
    return this.sf2Preset;
  }

  usesSf2(): boolean {
    return this.sf2 != null;
  }

  setGainDb(db: number) {
    this.gainDb = db;
    if (this.master) {
      this.master.gain.value = this.effectiveGain();
    }
  }

  getGainDb(): number {
    return this.gainDb;
  }

  setMute(mute: boolean) {
    this.muted = mute;
    if (this.master) this.master.gain.value = this.effectiveGain();
  }

  isMuted(): boolean {
    return this.muted;
  }

  setSolo(solo: boolean) {
    this.soloed = solo;
    if (this.master) this.master.gain.value = this.effectiveGain();
  }

  isSolo(): boolean {
    return this.soloed;
  }

  /** When false, instrument is silenced unless soloed (mix-style solo gate). */
  setSoloGate(open: boolean) {
    this.soloGate = open;
    if (this.master) this.master.gain.value = this.effectiveGain();
  }

  private effectiveGain(): number {
    if (this.muted) return 0;
    if (!this.soloGate && !this.soloed) return 0;
    return dbToLinear(this.gainDb);
  }

  async noteOn(
    pitch: number,
    velocity = 100,
    when?: number,
  ): Promise<void> {
    const ctx = await this.ensureContext();
    if (!this.master) return;
    const p = Math.max(0, Math.min(127, Math.round(pitch)));
    this.noteOff(p, when);
    const t = when ?? ctx.currentTime + this.latencySec;
    const vel = Math.max(1, Math.min(127, velocity)) / 127;
    if (this.program === "drums") {
      const gain = ctx.createGain();
      const hitDuration = p === 36 || p === 35 ? 0.34 : p === 42 ? 0.09 : 0.22;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.35 * vel, t + 0.002);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + hitDuration);
      if (p === 36 || p === 35) {
        const osc = ctx.createOscillator();
        osc.type = "sine";
        osc.frequency.setValueAtTime(145, t);
        osc.frequency.exponentialRampToValueAtTime(42, t + 0.12);
        osc.connect(gain);
        gain.connect(this.master);
        osc.start(t);
        osc.stop(t + hitDuration + 0.02);
        this.registerVoice(p, { osc: [osc], source: null, gain, filter: null });
      } else {
        const frames = Math.ceil(ctx.sampleRate * hitDuration);
        const noise = ctx.createBuffer(1, frames, ctx.sampleRate);
        const data = noise.getChannelData(0);
        for (let index = 0; index < frames; index += 1) data[index] = Math.random() * 2 - 1;
        const source = ctx.createBufferSource();
        source.buffer = noise;
        const filter = ctx.createBiquadFilter();
        filter.type = p === 42 || p === 46 ? "highpass" : "bandpass";
        filter.frequency.value = p === 42 || p === 46 ? 7600 : 1800;
        filter.Q.value = p === 42 || p === 46 ? 0.7 : 0.85;
        source.connect(filter);
        filter.connect(gain);
        gain.connect(this.master);
        source.start(t);
        source.stop(t + hitDuration + 0.02);
        this.registerVoice(p, { osc: [], source, gain, filter });
      }
      return;
    }
    const zone = this.sf2 ? pickSf2Zone(this.sf2, this.sf2Preset, p) : null;
    if (zone && zone.sample.length > 0) {
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.35 * vel, t + 0.01);
      const source = ctx.createBufferSource();
      const buf = ctx.createBuffer(1, zone.sample.length, zone.sampleRate);
      buf.getChannelData(0).set(zone.sample);
      source.buffer = buf;
      source.playbackRate.value = 2 ** ((p - zone.rootKey) / 12);
      if (zone.loop && zone.loopEnd > zone.loopStart + 8) {
        source.loop = true;
        source.loopStart = zone.loopStart / zone.sampleRate;
        source.loopEnd = zone.loopEnd / zone.sampleRate;
      }
      source.connect(gain);
      gain.connect(this.master);
      source.start(t);
      this.registerVoice(p, { osc: [], source, gain, filter: null });
      return;
    }
    const preset = TONAL_PRESETS[this.program];
    const wave = waveForPreset(ctx, preset);
    const frequency = midiToHz(p);
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    const brightness = Math.min(ctx.sampleRate * 0.45, frequency * preset.brightness * (0.75 + vel * 0.65));
    filter.frequency.setValueAtTime(brightness, t);
    if (preset.sustain < .4) {
      filter.frequency.setTargetAtTime(Math.max(frequency, brightness * .47), t + preset.attack, preset.decay / 2);
    }
    filter.Q.value = this.program === "lead" ? 1.8 : 0.7;
    const gain = ctx.createGain();
    const peak = (preset.detune ? .145 : .23) * vel ** 1.25;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(peak, t + preset.attack);
    gain.gain.setTargetAtTime(peak * preset.sustain, t + preset.attack, preset.decay);
    const oscs: OscillatorNode[] = [];
    const offsets = preset.detune ? [-preset.detune, preset.detune] : [0];
    for (const cents of offsets) {
      const osc = ctx.createOscillator();
      osc.setPeriodicWave(wave);
      osc.frequency.setValueAtTime(frequency, t);
      osc.detune.setValueAtTime(cents, t);
      osc.connect(filter);
      osc.start(t);
      oscs.push(osc);
    }
    filter.connect(gain);
    gain.connect(this.master);
    this.registerVoice(p, { osc: oscs, source: null, gain, filter, release: preset.release });
  }

  noteOff(pitch: number, when?: number) {
    const p = Math.max(0, Math.min(127, Math.round(pitch)));
    const voice = this.voices.get(p);
    if (!voice || !this.ctx) return;
    const t = when ?? this.ctx.currentTime + 0.005;
    try {
      const release = voice.release ?? 0.12;
      const stopAt = t + release + 0.01;
      const gain = voice.gain.gain;
      if (typeof gain.cancelAndHoldAtTime === "function") {
        gain.cancelAndHoldAtTime(t);
      } else {
        const level = Math.max(0.0001, gain.value);
        gain.cancelScheduledValues(t);
        gain.setValueAtTime(level, t);
      }
      gain.setTargetAtTime(0, t, release / 7);
      for (const osc of voice.osc) {
        osc.stop(stopAt);
      }
      try {
        voice.source?.stop(stopAt);
      } catch {
        /* already stopped */
      }
    } catch {
      /* already stopped */
    }
    this.voices.delete(p);
  }

  allNotesOff() {
    const time = this.ctx?.currentTime ?? 0;
    for (const voice of this.scheduledVoices) {
      voice.gain.gain.cancelScheduledValues(time);
      voice.gain.gain.setValueAtTime(0, time);
      for (const oscillator of voice.osc) {
        try { oscillator.stop(time); } catch { /* already ended */ }
      }
      try { voice.source?.stop(time); } catch { /* already ended */ }
    }
    this.scheduledVoices.clear();
    this.voices.clear();
  }

  async dispose() {
    this.allNotesOff();
    if (this.ctx && this.ownsContext && "close" in this.ctx) {
      await this.ctx.close().catch(() => undefined);
    }
    if (this.ownsContext) this.ctx = null;
    this.master = null;
  }
}
