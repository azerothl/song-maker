import type { ScoreDocument, ScoreVoice } from "./score";

type PianoNote = ScoreVoice["notes"][number];

export function replaceVoiceNotes(document: ScoreDocument, voiceId: string, notes: ScoreVoice["notes"]): ScoreDocument {
  return {
    ...document,
    source: "manual",
    version: document.version + 1,
    voices: document.voices.map(voice => voice.id === voiceId ? { ...voice, notes } : voice),
  };
}

export function movePianoNotes(notes: PianoNote[], selected: ReadonlySet<string>, ticks: number, semitones: number) {
  for (const note of notes) {
    if (!selected.has(note.id)) continue;
    if (ticks < 0) ticks = Math.max(ticks, -note.startTick);
    if (semitones < 0) semitones = Math.max(semitones, -note.pitch);
    if (semitones > 0) semitones = Math.min(semitones, 127 - note.pitch);
  }
  if (!ticks && !semitones) return notes;
  return notes.map(note => selected.has(note.id)
    ? { ...note, startTick: note.startTick + ticks, pitch: note.pitch + semitones }
    : note);
}

export function clampPianoDurationDelta(notes: PianoNote[], selected: ReadonlySet<string>, delta: number) {
  if (delta >= 0) return delta;
  for (const note of notes) {
    if (selected.has(note.id)) delta = Math.max(delta, 1 - note.durationTick);
  }
  return delta;
}

export function resizePianoNotes(notes: PianoNote[], selected: ReadonlySet<string>, delta: number) {
  const ticks = clampPianoDurationDelta(notes, selected, delta);
  if (!ticks) return notes;
  return notes.map(note => selected.has(note.id)
    ? { ...note, durationTick: note.durationTick + ticks }
    : note);
}

export function quantizePianoNotes(
  notes: PianoNote[],
  selection: ReadonlySet<string> | null,
  grid: number,
  strength: number,
  target: "start" | "end" | "both",
) {
  if (!strength) return notes;
  const snap = (tick: number) => Math.round(tick + (Math.round(tick / grid) * grid - tick) * strength);
  return notes.map(note => {
    if (selection && !selection.has(note.id)) return note;
    const originalEnd = note.startTick + note.durationTick;
    const startTick = target === "end" ? note.startTick : snap(note.startTick);
    const endTick = target === "start" ? startTick + note.durationTick : snap(originalEnd);
    const durationTick = Math.max(1, endTick - startTick);
    return startTick === note.startTick && durationTick === note.durationTick
      ? note
      : { ...note, startTick, durationTick };
  });
}
