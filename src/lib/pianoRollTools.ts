import type { ModeName, ScoreVoice } from "./score";

type PianoNote = ScoreVoice["notes"][number];

const NATURAL: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const INTERVALS = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
};

export function scaleDegree(pitch: number, tonic: string, mode: ModeName) {
  const root = NATURAL[tonic[0]] + (tonic[1] === "#" ? 1 : tonic[1] === "b" ? -1 : 0);
  const interval = (pitch - root + 12) % 12;
  return interval === 0 ? "root" : INTERVALS[mode].includes(interval) ? "in" : "out";
}

type Cell = { column: number; pitch: number };

/** A stroke is provisional until pointerup. Fill skipped columns even on a fast drag. */
export function createPencilStroke(notes: readonly PianoNote[], step: number) {
  const existing = new Map<number, PianoNote[]>();
  for (const note of notes) {
    const row = existing.get(note.pitch) ?? [];
    row.push(note);
    existing.set(note.pitch, row);
  }
  const drawn = new Map<number, Cell>();
  let previous: Cell | undefined;

  function add(column: number, pitch: number) {
    const key = column * 128 + pitch;
    if (drawn.has(key)) return;
    const start = column * step;
    if (existing.get(pitch)?.some(note =>
      note.startTick < start + step && note.startTick + note.durationTick > start)) return;
    drawn.set(key, { column, pitch });
  }

  return (cell: Cell) => {
    const before = drawn.size;
    if (previous && previous.column !== cell.column) {
      const delta = cell.column - previous.column;
      for (let i = 1; i < Math.abs(delta); i++) {
        const pitch = previous.pitch + (cell.pitch - previous.pitch) * i / Math.abs(delta);
        add(previous.column + i * Math.sign(delta), Math.round(pitch));
      }
    }
    add(cell.column, cell.pitch);
    previous = cell;
    return drawn.size === before ? null : Array.from(drawn.values());
  };
}
