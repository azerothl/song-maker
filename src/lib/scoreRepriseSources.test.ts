import assert from "node:assert/strict";
import { it } from "node:test";
import { scoreRepriseSources } from "./scoreRepriseSources";
import type { PlaybackSources } from "./types";

const emptyPlayback: PlaybackSources = { mode: "stems", label: "", stems: [] };

it("has no audio to offer in an empty project or a project with only MIDI", () => {
  assert.deepEqual(scoreRepriseSources(null), []);
  assert.deepEqual(scoreRepriseSources({
    ...emptyPlayback,
    stems: [
      { trackId: "midi", role: "midi", name: "MIDI", path: "C:/project/preview.wav" },
      { trackId: "missing", role: "user", name: "Missing", path: "" },
    ],
  }), []);
});

it("uses the active take directly when there are no readable audio tracks", () => {
  const path = "C:/project/generations/gen-001/audio.wav";
  const [take] = scoreRepriseSources({
    ...emptyPlayback, mode: "generation", generationWav: path,
  });
  assert.equal(take?.kind, "mixdown");
  assert.equal(take?.path, path);
});

it("offers the project mix and passes the resolved file path for each audio track", () => {
  const path = "C:/project/imports/vocals.wav";
  const sources = scoreRepriseSources({
    ...emptyPlayback,
    generationWav: "C:/project/generations/gen-001/audio.wav",
    stems: [{ trackId: "vocals", role: "vocals", name: "Vocals", path }],
  });
  assert.deepEqual(sources.map(({ kind, id, path }) => [kind, id, path]), [
    ["mixdown", "mixdown", undefined],
    ["user_track", "vocals", path],
  ]);
});
