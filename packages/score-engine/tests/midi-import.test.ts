import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyQuantization,
  buildMinimalMidi,
  exportScoreDocumentToMidi,
  importMidiToScoreDocument,
  INTERNAL_PPQ,
  validateForAbcExport,
} from "../src/index.js";

describe("MIDI → ScoreDocument", () => {
  it("importe une piste mono, convertit vers PPQ 960", () => {
    const midi = buildMinimalMidi({
      ppq: 480,
      tempoBpm: 88,
      notes: [
        { startTick: 0, durationTick: 240, pitch: 64 },
        { startTick: 240, durationTick: 240, pitch: 67 },
      ],
    });
    const { document, originalTracks, issues } = importMidiToScoreDocument(
      midi,
      { id: "midi-test" },
    );

    assert.equal(document.ppq, INTERNAL_PPQ);
    assert.equal(document.source, "midi");
    assert.equal(document.tempoMap[0]?.quarterBpm, 88);
    assert.equal(originalTracks.length, 1);
    assert.equal(document.voices[0]?.notes.length, 2);
    // 480 PPQ → 960 : ticks × 2
    assert.equal(document.voices[0]?.notes[0]?.startTick, 0);
    assert.equal(document.voices[0]?.notes[0]?.durationTick, 480);
    assert.equal(document.voices[0]?.notes[0]?.pitch, 64);
    assert.ok(Array.isArray(issues));
  });

  it("ne quantifie pas sans confirmation", () => {
    const midi = buildMinimalMidi({
      ppq: 960,
      tempoBpm: 120,
      notes: [{ startTick: 10, durationTick: 100, pitch: 60 }],
    });
    const { document, suggestedQuantizeTicks } = importMidiToScoreDocument(midi);
    assert.equal(document.voices[0]?.notes[0]?.startTick, 10);
    assert.equal(suggestedQuantizeTicks, 120);

    const quantized = applyQuantization(document, 120);
    assert.equal(quantized.voices[0]?.notes[0]?.startTick, 0);
  });

  it("signale une tempo map trop longue à l’export", () => {
    const midi = buildMinimalMidi({
      ppq: 960,
      tempoBpm: 88,
      notes: [{ startTick: 0, durationTick: 960, pitch: 60 }],
    });
    const { document } = importMidiToScoreDocument(midi);
    document.tempoMap.push({ tick: 1920, quarterBpm: 100 });
    const v = validateForAbcExport(document, { cot: "melody" });
    assert.equal(v.ok, false);
    assert.ok(v.issues.some((i) => i.code === "tempo_map_too_long"));
  });
});

describe("MIDI format 1 conductor and percussion", () => {
  const lead = [
    { id: "c1", startTick: 0, durationTick: 480, pitch: 60, velocity: 92, channel: 0 },
    { id: "c2", startTick: 600, durationTick: 240, pitch: 67, velocity: 78, channel: 0 },
  ];
  const drums = [36, 42, 46, 49].map((pitch) => ({
    id: String(pitch), startTick: 0, durationTick: 240, pitch, velocity: 110, channel: 9,
  }));

  function fixture({ includeLead = true, includeDrums = true } = {}) {
    const { document } = importMidiToScoreDocument(buildMinimalMidi({ notes: [] }));
    document.tempoMap = [{ tick: 0, quarterBpm: 120 }, { tick: 1920, quarterBpm: 100 }];
    document.timeSignatures = [{ tick: 0, numerator: 7, denominator: 8 }];
    document.keySignatures = [{ tick: 0, tonic: "D", mode: "major" }];
    document.voices = [
      ...(includeLead ? [{ id: "lead", name: "Lead", role: "other" as const, notes: lead }] : []),
      ...(includeDrums ? [{ id: "kit", name: "Kit", role: "other" as const, notes: drums }] : []),
      {
        id: "control", name: "Sustain", role: "other", notes: [],
        midiControllers: [{ id: "cc", kind: "sustain", channel: 0, tick: 2, value: 127 }],
      },
      { id: "spare", name: "Spare", role: "other", notes: [] },
    ];
    return exportScoreDocumentToMidi(document);
  }

  it("keeps all global maps and original indexes without creating a conductor voice", () => {
    const result = importMidiToScoreDocument(fixture());
    assert.deepEqual(result.document.voices.map(({ id, name }) => [id, name]), [
      ["voice-1", "Lead"], ["voice-2", "Kit"], ["voice-3", "Sustain"], ["voice-4", "Spare"],
    ]);
    assert.deepEqual(result.originalTracks.map(({ index, noteCount }) => [index, noteCount]), [
      [0, 0], [1, 2], [2, 4], [3, 0], [4, 0],
    ]);
    assert.deepEqual(result.document.tempoMap, [
      { tick: 0, quarterBpm: 120 }, { tick: 1920, quarterBpm: 100 },
    ]);
    assert.deepEqual(result.document.timeSignatures, [{ tick: 0, numerator: 7, denominator: 8 }]);
    assert.deepEqual(result.document.keySignatures, [{ tick: 0, tonic: "D", mode: "major" }]);
    assert.deepEqual(result.document.voices[2]?.midiControllers, [
      { id: "trk3-cc0", kind: "sustain", channel: 0, tick: 2, value: 127 },
    ]);
  });

  it("keeps every note but does not choose the busy drum kit as melody or warn for its hits", () => {
    const { document, issues } = importMidiToScoreDocument(fixture());
    assert.deepEqual(document.voices.filter((v) => v.abcVoice === "Vocal").map((v) => v.name), ["Lead"]);
    assert.deepEqual(document.voices.find((v) => v.name === "Kit")?.notes.map(({ id, ...note }) => note),
      drums.map(({ id, ...note }) => note));
    assert.ok(!issues.some((issue) => issue.code === "midi_overlapping_notes"));
    const roundtrip = importMidiToScoreDocument(exportScoreDocumentToMidi(document)).document;
    assert.deepEqual(roundtrip.voices, document.voices);
  });

  it("leaves a percussion-only score without an automatic vocal part", () => {
    const { document } = importMidiToScoreDocument(fixture({ includeLead: false }));
    assert.equal(document.voices[0]?.name, "Kit");
    assert.equal(document.voices[0]?.notes.length, 4);
    assert.ok(document.voices.every((v) => v.role !== "melody" && v.abcVoice !== "Vocal"));
  });

  it("preserves deliberate overrides by original track index", () => {
    const { document } = importMidiToScoreDocument(fixture(), { melodyTrackIndex: 2 });
    assert.equal(document.voices.find((v) => v.abcVoice === "Vocal")?.name, "Kit");
  });

  it("still diagnoses overlapping pitched notes in format 0", () => {
    const { document, issues } = importMidiToScoreDocument(buildMinimalMidi({
      notes: [
        { startTick: 0, durationTick: 480, pitch: 60 },
        { startTick: 240, durationTick: 480, pitch: 64 },
      ],
    }));
    assert.equal(document.voices[0]?.abcVoice, "Vocal");
    assert.equal(issues.filter((issue) => issue.code === "midi_overlapping_notes").length, 1);
  });

  it("does not suppress the first track in format 1 when it carries notes", () => {
    const formatOne = buildMinimalMidi({ notes: [{ startTick: 0, durationTick: 240, pitch: 64 }] });
    new DataView(formatOne.buffer).setUint16(8, 1);
    const { document } = importMidiToScoreDocument(formatOne);
    assert.equal(document.voices[0]?.id, "voice-0");
    assert.equal(document.voices[0]?.notes[0]?.pitch, 64);
  });
});
