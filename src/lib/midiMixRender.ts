import type { ScoreDocument, ScoreVoice, ScoreVst3Instrument } from "@song-maker/score-engine";
import { api } from "./api";
import { INSTRUMENT_PROGRAMS, SoftSynth, type InstrumentProgram } from "./midiInstrument";
import type { DecodedStem } from "./mixBakeCore";
import { scoreTicksToSeconds } from "./scoreTiming";
import type { MixDoc, Vst3MidiNote } from "./types";
import { t } from "../ui/i18n";

/** Only voices linked to an arrangement track are mixed, preventing a score draft
 * or a transcription reference from sounding a second time beside the source. */
export function arrangementMidiVoices(mix: MixDoc | null, score: ScoreDocument | null): ScoreVoice[] {
  if (!mix || !score) return [];
  const ids = new Set(mix.tracks.filter(track => track.role.toLowerCase() === "midi").map(track => track.id));
  return score.voices.filter(voice => ids.has(voice.id) && voice.notes.length > 0);
}

export function hasArrangementMidi(mix: MixDoc | null, score: ScoreDocument | null): boolean {
  return arrangementMidiVoices(mix, score).length > 0;
}

export function planarPcm(bytes: ArrayBuffer | Uint8Array | number[], trackId: string, sampleRate: number): DecodedStem {
  const data = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : Array.isArray(bytes) ? Uint8Array.from(bytes) : bytes;
  if (!data.byteLength || data.byteLength % 8 !== 0) throw new Error("Audio MIDI stéréo invalide.");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const left = new Float32Array(data.byteLength / 8);
  const right = new Float32Array(left.length);
  for (let frame = 0; frame < left.length; frame += 1) {
    left[frame] = view.getFloat32(frame * 8, true);
    right[frame] = view.getFloat32(frame * 8 + 4, true);
    if (!Number.isFinite(left[frame]) || !Number.isFinite(right[frame])) throw new Error("Audio MIDI non valide.");
  }
  return { trackId, left, right, sampleRate };
}

export async function renderVst3Audition(
  context: AudioContext,
  instrument: ScoreVst3Instrument,
  note: Pick<Vst3MidiNote, "pitch" | "velocity" | "channel">,
): Promise<AudioBuffer> {
  if (context.state === "suspended") await context.resume();
  const sampleRate = 48_000;
  const pcm = await api.vst3RenderMidiPcm({
    pluginPath: instrument.pluginPath,
    parameters: instrument.parameters,
    pluginStateB64: instrument.stateB64,
    sampleRate,
    renderFrames: 24_000,
    midiNotes: [{ ...note, startFrame: 0, endFrame: 8_640 }],
  });
  const { left, right } = planarPcm(pcm, "", sampleRate);
  if (!left.some(sample => Math.abs(sample) > 0.000001) &&
      !right.some(sample => Math.abs(sample) > 0.000001)) {
    throw new Error(t("production.midi.previewSilent"));
  }
  const buffer = context.createBuffer(2, left.length, sampleRate);
  buffer.getChannelData(0).set(left);
  buffer.getChannelData(1).set(right);
  return buffer;
}

export async function renderMidiMixStems(mix: MixDoc, score: ScoreDocument | null): Promise<DecodedStem[]> {
  if (!score) return [];
  const sampleRate = mix.sampleRate || 48_000;
  const jobs = arrangementMidiVoices(mix, score).map(voice => {
    const toFrame = (tick: number) => Math.round(scoreTicksToSeconds(score, tick) * sampleRate);
    const notes = voice.notes.map(note => {
      const startFrame = toFrame(note.startTick);
      return {
        startFrame, endFrame: Math.max(startFrame + 1, toFrame(note.startTick + note.durationTick)),
        pitch: note.pitch, velocity: note.velocity, channel: note.channel,
      };
    });
    const controllers = voice.vst3Instrument ? (voice.midiControllers ?? []).map(event => ({
      frame: toFrame(event.tick), kind: event.kind, channel: event.channel, value: event.value,
    })) : [];
    const end = notes.reduce((frame, note) => Math.max(frame, note.endFrame), 0);
    const frames = controllers.reduce((frame, event) => Math.max(frame, event.frame + 1), end)
      + Math.ceil(sampleRate * 0.2);
    if (!Number.isSafeInteger(frames) || frames <= 0 || frames * 8 > 512 * 1024 * 1024) {
      throw new Error("La piste MIDI est trop longue pour ce rendu.");
    }
    return { voice, notes, frames, controllers };
  });
  const render = async ({ voice, notes, frames, controllers }: typeof jobs[number]) => {
    if (voice.vst3Instrument) {
      const instrument = voice.vst3Instrument;
      const pcm = await api.vst3RenderMidiPcm({
        pluginPath: instrument.pluginPath, parameters: instrument.parameters,
        pluginStateB64: instrument.stateB64, sampleRate, renderFrames: frames, midiNotes: notes,
        midiControllers: controllers,
      });
      return planarPcm(pcm, voice.id, sampleRate);
    }
    const context = new OfflineAudioContext(2, frames, sampleRate);
    const synth = new SoftSynth({ context, latencySec: 0 });
    try {
      const program = voice.instrumentProgram ?? "piano";
      if (!INSTRUMENT_PROGRAMS.includes(program as InstrumentProgram)) throw new Error("Instrument MIDI non pris en charge.");
      synth.setProgram(program as InstrumentProgram);
      for (const note of [...notes].sort((a, b) => a.startFrame - b.startFrame)) {
        await synth.noteOn(note.pitch, note.velocity, note.startFrame / sampleRate);
        synth.noteOff(note.pitch, note.endFrame / sampleRate);
      }
      const buffer = await context.startRendering();
      return { trackId: voice.id, left: new Float32Array(buffer.getChannelData(0)),
        right: new Float32Array(buffer.getChannelData(1)), sampleRate };
    } finally {
      await synth.dispose();
    }
  };
  const result: DecodedStem[] = [];
  for (let index = 0; index < jobs.length;) {
    let end = index + 1;
    let bytes = jobs[index].frames * 8;
    // Keep parallel worker memory bounded. Large renders still run individually.
    while (jobs[index].voice.vst3Instrument && end < jobs.length && end - index < 4 &&
      jobs[end].voice.vst3Instrument && bytes + jobs[end].frames * 8 <= 64 * 1024 * 1024) {
      bytes += jobs[end].frames * 8;
      end += 1;
    }
    const batch = await Promise.allSettled(jobs.slice(index, end).map(render));
    for (const stem of batch) {
      if (stem.status === "rejected") throw stem.reason;
      result.push(stem.value);
    }
    index = end;
  }
  return result;
}
