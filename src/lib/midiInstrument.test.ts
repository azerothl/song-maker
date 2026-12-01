import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseMidiMessage } from "./midiInput.ts";
import { INSTRUMENT_PROGRAMS, SoftSynth } from "./midiInstrument.ts";
import { createEmptyScoreDocument } from "./score.ts";
import { quantizeSecondsToTick } from "./midiScorePlayer.ts";

describe("midiInput", () => {
  it("parses note on/off", () => {
    const on = parseMidiMessage(Uint8Array.of(0x90, 60, 100), 1);
    assert.deepEqual(on, {
      type: "noteon",
      pitch: 60,
      velocity: 100,
      channel: 0,
      timeStamp: 1,
    });
    const offVel = parseMidiMessage(Uint8Array.of(0x90, 60, 0), 2);
    assert.equal(offVel?.type, "noteoff");
    const off = parseMidiMessage(Uint8Array.of(0x80, 60, 40), 3);
    assert.equal(off?.type, "noteoff");
  });

  it("preserves MIDI channel and values for modulation, sustain and pitch bend", () => {
    assert.deepEqual(parseMidiMessage(Uint8Array.of(0xb4, 1, 100), 1),
      { type: "controller", kind: "modulation", channel: 4, value: 100, timeStamp: 1 });
    assert.deepEqual(parseMidiMessage(Uint8Array.of(0xbf, 64, 0), 2),
      { type: "controller", kind: "sustain", channel: 15, value: 0, timeStamp: 2 });
    assert.deepEqual(parseMidiMessage(Uint8Array.of(0xe2, 0x7f, 0x40), 3),
      { type: "controller", kind: "pitchBend", channel: 2, value: 8319, timeStamp: 3 });
  });

  it("ignores unsupported and incomplete messages", () => {
    assert.equal(parseMidiMessage(Uint8Array.of(0xb0, 7, 100), 0), null);
    assert.equal(parseMidiMessage(Uint8Array.of(0xb0, 64), 0), null);
  });
});

describe("midiInstrument programs", () => {
  it("does not resume an offline context before rendering", async () => {
    const context = { state: "suspended", startRendering() {}, resume() { throw new Error("offline resume"); },
      createGain: () => ({ gain: { value: 0 }, connect() {} }), destination: {} } as unknown as OfflineAudioContext;
    const synth = new SoftSynth({ context });
    assert.equal(await synth.ensureContext(), context);
  });
  it("lists the built-in melodic and drum programs while keeping SF2 optional", () => {
    assert.deepEqual(INSTRUMENT_PROGRAMS, [
      "piano",
      "epiano",
      "organ",
      "bass",
      "strings",
      "lead",
      "pad",
      "pluck",
      "drums",
    ]);
  });
});

describe("midiScorePlayer quantize", () => {
  it("quantizes free timing to tick grid", () => {
    const doc = createEmptyScoreDocument();
    // 0.5 s at 120 BPM = 960 ticks
    const tick = quantizeSecondsToTick(0.5, doc, 120);
    assert.equal(tick, 960);
  });
});
