import assert from "node:assert/strict";
import { it } from "node:test";
import { chromium } from "playwright";
import { startCaptureViteServer, stopCaptureViteServer } from "./captureViteServer";
import type { MixDoc } from "../lib/types";

// A real, decodable 10 ms mono PCM16 WAV. No microphone or model required.
function wavUrl(amplitude: number) {
  const pcm = Buffer.alloc(44 + 480 * 2);
  pcm.write("RIFF", 0);
  pcm.writeUInt32LE(pcm.length - 8, 4);
  pcm.write("WAVEfmt ", 8);
  pcm.writeUInt32LE(16, 16);
  pcm.writeUInt16LE(1, 20);
  pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(48_000, 24);
  pcm.writeUInt32LE(96_000, 28);
  pcm.writeUInt16LE(2, 32);
  pcm.writeUInt16LE(16, 34);
  pcm.write("data", 36);
  pcm.writeUInt32LE(pcm.length - 44, 40);
  pcm.writeInt16LE(amplitude * 32768, 44);
  return "data:audio/wav;base64," + pcm.toString("base64");
}

it("exports the saved project's automation and selected take after a reload", async () => {
  const server = await startCaptureViteServer(5263);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.addInitScript("window.__name = target => target");
    await page.goto("http://127.0.0.1:5263/");
    await page.evaluate(async () => {
      const statePath = "/src/lib/productionState.ts";
      const state = await import(statePath);
      state.setProductionProjectScope("saved");
      state.setAutomationLanePoints("mix", "voice", "volume", [{ timeMs: 0, value: -20 }]);
    });
    await page.reload();
    const results = await page.evaluate(async (audio) => {
      const statePath = "/src/lib/productionState.ts";
      const exportPath = "/src/lib/exportMix.ts";
      const apiPath = "/src/lib/api.ts";
      const state = await import(statePath);
      const { exportSavedProjectWav, exportProjectAudio } = await import(exportPath);
      const { api } = await import(apiPath) as typeof import("../lib/api");
      const clip = {
        id: "a", trackId: "voice", sourcePath: "a", sourceSha256: "",
        startMs: 75, offsetMs: 0, durationMs: 10, gainDb: 0, fadeInMs: 0, fadeOutMs: 0,
      };
      const mix: MixDoc = {
        schema: "songmaker.mix", schemaVersion: 1, id: "mix", separationId: "",
        sampleRate: 48_000, masterGainDb: 0, peakCeilingDb: 0,
        tracks: [{
          id: "voice", name: "Voice", role: "user", gainDb: 0, pan: -1,
          mute: false, solo: false, locked: false, aiSeparated: false, clips: [clip],
        }],
      };
      const sources = { mode: "stems", label: "Voice", stems: [{
        trackId: "voice", role: "user", name: "Voice", path: audio.a, sourcePaths: audio,
      }] };
      api.loadMix = async () => mix;
      let lookups = 0;
      api.playbackSources = async () => {
        lookups++;
        return sources;
      };
      api.loadProductionOverlayDisk = async (id) => id === "disk"
        ? { mixId: "mix", volumePointsByTrack: { voice: [{ timeMs: 0, value: -40 }] } }
        : null;
      api.exportAudio = async () => "native";
      const pulses: Array<[number, number, number]> = [];
      api.exportPcmAudio = async (_, { pcmLe }) => {
        const samples = new Float32Array(Uint8Array.from(pcmLe).buffer);
        const first = samples.findIndex(x => x !== 0);
        pulses.push([samples.length / 2, first / 2, samples[first]]);
        return "rendered";
      };
      const cached = await exportSavedProjectWav("saved");
      // A different open project with the same mix ID must not affect export.
      state.setProductionProjectScope("other");
      state.setAutomationLanePoints("mix", "voice", "volume", [{ timeMs: 0, value: 6 }]);
      const disk = await exportSavedProjectWav("disk");
      const plain = await exportSavedProjectWav("plain");
      state.setProductionProjectScope(null);
      mix.tracks[0].clips = [
        { ...clip, takeActive: false, takeGroupId: "pair" },
        { ...clip, id: "b", sourcePath: "b", takeActive: true, takeGroupId: "pair" },
      ];
      // playback_sources includes inactive paths in the map, but the file
      // need not exist. A failed decode here would break the selected take.
      sources.stems[0].path = audio.b;
      sources.stems[0].sourcePaths = { a: "data:audio/wav;base64,AA==", b: audio.b };
      const selectedNative = await exportSavedProjectWav("plain");
      const selected = await exportSavedProjectWav("saved");
      state.setProductionProjectScope("studio");
      state.setAutomationLanePoints("mix", "voice", "volume", [{ timeMs: 0, value: 0 }]);
      const studio = await exportProjectAudio("plain", "wav", mix, sources);
      // A stale generation is not a replacement for a missing recording.
      const refused = await exportProjectAudio("plain", "wav", mix, {
        mode: "generation", label: "Old", generationWav: audio.a, stems: [],
      }).then(() => false, (err: Error) => err.message.includes("Voice"));
      const partial = { ...sources, stems: [{ ...sources.stems[0], trackId: "unrelated" }] };
      const missing = await exportProjectAudio("studio", "wav", mix, partial)
        .then(() => false, (err: Error) => err.message.includes("Voice"));

      // No source lookup or missing-file error when only inactive takes remain.
      mix.tracks[0].clips[1].takeActive = false;
      const fallback = await exportProjectAudio("studio", "wav", mix, {
        mode: "generation", label: "Generation", generationWav: audio.a, stems: [],
      });
      const fallbackSaved = await exportSavedProjectWav("saved");
      return {
        cached, disk, plain, selectedNative, selected, studio, refused, missing,
        fallback, fallbackSaved, lookups, pulses,
      };
    }, { a: wavUrl(0.25), b: wavUrl(-0.5) });
    assert.equal(results.cached, "rendered");
    assert.equal(results.disk, "rendered");
    assert.equal(results.plain, "native");
    assert.equal(results.selectedNative, "native");
    assert.equal(results.fallback, "native");
    assert.equal(results.fallbackSaved, "native");
    assert.equal(results.lookups, 3);
    assert.equal(results.missing, true);
    assert.equal(results.selected, "rendered");
    assert.equal(results.studio, "rendered");
    assert.equal(results.refused, true);
    assert.equal(results.pulses.length, 4);
    const expected = [0.025, 0.0025, -0.05, -0.5];
    results.pulses.forEach(([frames, position, amplitude], i) => {
      assert.equal(frames, 4080);
      assert.equal(position, 3600);
      // PCM16 decoders may normalize positive samples by 32767 or 32768.
      assert.ok(Math.abs(amplitude - expected[i]) <= 1 / 32768);
    });
  } finally {
    await browser.close();
    await stopCaptureViteServer(server);
  }
});

it("quick WAV export uses the saved project's tempo when the mix has no tempo map", async () => {
  const server = await startCaptureViteServer(0);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
    await page.addInitScript("window.__name = target => target");
    await page.goto(`http://127.0.0.1:${server.config.server.port}/projects-capture.html`);
    const row = page.locator("tbody tr").filter({ hasText: "Projet vide" });
    await row.waitFor();
    await page.evaluate(async (audio) => {
      const statePath = "/src/lib/productionState.ts";
      const apiPath = "/src/lib/api.ts";
      const state = await import(statePath);
      const { api } = await import(apiPath) as typeof import("../lib/api");
      state.setProductionProjectScope("other");
      state.setProductionTempoBpm(60);
      const clip = {
        id: "a", trackId: "voice", sourcePath: "a", sourceSha256: "",
        startMs: 0, offsetMs: 0, durationMs: 10, gainDb: 0, fadeInMs: 0, fadeOutMs: 0,
      };
      const mix: MixDoc = {
        schema: "songmaker.mix", schemaVersion: 1, id: "mix", separationId: "",
        sampleRate: 48_000, masterGainDb: 0, peakCeilingDb: 0, tempoMap: [],
        tracks: [{
          id: "voice", name: "Voice", role: "user", gainDb: 0, pan: -1,
          mute: false, solo: false, locked: false, aiSeparated: false, clips: [clip],
        }],
      };
      const before = JSON.stringify(mix);
      const reads: string[] = [];
      Object.assign(api, {
        openProject: async (id: string) => {
          reads.push(id);
          return { tempoBpm: 120 };
        },
      });
      api.loadMix = async () => mix;
      api.playbackSources = async () => ({ mode: "stems", label: "Voice", stems: [
        { trackId: "voice", role: "user", name: "Voice", path: audio },
      ] });
      api.loadProductionOverlayDisk = async () => ({
        mixId: "mix", effectsByTrack: { voice: [{
          id: "echo", kind: "delay", enabled: true,
          params: { sync: true, division: "1/4", tempoBpm: 0, delayMs: 350, mix: 1, feedback: 0 },
        }] },
      });
      api.exportPcmAudio = async (_, { pcmLe }) => {
        const samples = new Float32Array(Uint8Array.from(pcmLe).buffer);
        document.body.dataset.probe = JSON.stringify({
          frame: samples.findIndex(x => x !== 0) / 2, reads,
          unchanged: before === JSON.stringify(mix), studioTempo: state.getProductionTempoBpm(),
        });
        return "rendered";
      };
    }, wavUrl(0.25));
    await row.locator(".row-actions button").first().press("Enter");
    await page.getByRole("button", { name: /^(Exporter|Export)$/ }).press("Enter");
    const result = await page.locator("body[data-probe]").getAttribute("data-probe", { timeout: 5000 });
    // 1/4 at 120 BPM = 500 ms, not the free delay (350 ms) or the open studio (1000 ms).
    assert.deepEqual(JSON.parse(result!), {
      frame: 24_000, reads: ["empty-project"], unchanged: true, studioTempo: 60,
    });
  } finally {
    await browser.close();
    await stopCaptureViteServer(server);
  }
});
