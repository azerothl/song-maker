import assert from "node:assert/strict";
import { it } from "node:test";
import { createPencilStroke, scaleDegree } from "./pianoRollTools.ts";

it("fills skipped columns in both directions and never repeats a cell", () => {
  const stroke = createPencilStroke([], 240);
  const a = { column: 1, pitch: 60 };
  const b = { column: 4, pitch: 63 };
  const line = [a, { column: 2, pitch: 61 }, { column: 3, pitch: 62 }, b];
  assert.deepEqual(stroke(a), [a]);
  assert.deepEqual(stroke(b), line);
  assert.equal(stroke(a), null);
  const reverse = createPencilStroke([], 240);
  reverse(b);
  assert.deepEqual(reverse(a), line.reverse());
});

it("protects overlapping notes of the same pitch but allows chords and adjacent cells", () => {
  const note = { id: "original", pitch: 60, startTick: 150, durationTick: 330, velocity: 80 };
  const stroke = createPencilStroke([note], 240);
  assert.equal(stroke({ column: 0, pitch: 60 }), null);
  assert.equal(stroke({ column: 1, pitch: 60 }), null);
  const adjacent = { column: 2, pitch: 60 };
  const harmony = { column: 2, pitch: 64 };
  assert.deepEqual(stroke(adjacent), [adjacent]);
  assert.deepEqual(stroke(harmony), [adjacent, harmony]);
});

it("shows the tonic and seven scale pitches for major and natural minor", () => {
  for (const [tonic, mode, pitches] of [
    ["F#", "major", [6, 8, 10, 11, 1, 3, 5]],
    ["Bb", "minor", [10, 0, 1, 3, 5, 6, 8]],
  ] as const) {
    for (let pitch = 0; pitch < 128; pitch++) {
      const expected = pitch % 12 === pitches[0] ? "root" : pitches.some(pc => pc === pitch % 12) ? "in" : "out";
      assert.equal(scaleDegree(pitch, tonic, mode), expected);
    }
  }
  assert.equal(scaleDegree(61, "Db", "major"), "root");
  assert.equal(scaleDegree(61, "C#", "minor"), "root");
});
