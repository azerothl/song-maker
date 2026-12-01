import assert from "node:assert/strict";
import { it } from "node:test";
import { movePianoNotes, quantizePianoNotes } from "./pianoRollEdits.ts";

const notes = [
  { id: "a", startTick: 310, durationTick: 173, pitch: 121, velocity: 70 },
  { id: "b", startTick: 314, durationTick: 291, pitch: 126, velocity: 90 },
  { id: "c", startTick: 476, durationTick: 490, pitch: 51, velocity: 90 },
];
const selection = new Set(["a", "b"]);

it("clamps group movement once so notes keep their intervals", () => {
  const moved = movePianoNotes(notes, selection, -960, 12);
  assert.deepEqual(moved.map(n => [n.startTick, n.pitch]), [[0, 122], [4, 127], [476, 51]]);
  assert.equal(moved[2], notes[2]);
});

it("quantizes only the selected notes and preserves the other edge when specified", () => {
  assert.equal(quantizePianoNotes(notes, selection, 320, 0, "both"), notes);
  const starts = quantizePianoNotes(notes, selection, 320, 1, "start");
  assert.deepEqual(starts.map(n => [n.startTick, n.durationTick]), [[320, 173], [320, 291], [476, 490]]);
  const ends = quantizePianoNotes(notes, selection, 320, 0.5, "end");
  assert.deepEqual(ends.map(n => [n.startTick, n.startTick + n.durationTick]), [[310, 562], [314, 623], [476, 966]]);
});
