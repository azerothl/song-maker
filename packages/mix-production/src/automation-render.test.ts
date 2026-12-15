import { describe, expect, it, vi } from "vitest";
import {
  createMixProductionToolkit,
  defaultBus,
  defaultSend,
  renderMixOffline,
  sampleAutomationPoints,
  type MixAutomationEngine,
} from "./index.js";

describe("offline automation", () => {
  it("keeps stable coincident points, endpoints, and non-monotone seeks", () => {
    const { automation } = createMixProductionToolkit();
    const points = [
      { timeMs: 200, value: 10 },
      { timeMs: 100, value: 2 },
      { timeMs: 0, value: 0 },
      { timeMs: 100, value: 6 },
    ];
    automation.setLane("m", { trackId: "t", target: "volume", points });
    for (const [at, expected] of [[150, 8], [100, 2], [50, 1], [300, 10], [-1, 0]]) {
      expect(sampleAutomationPoints(points, at!)).toBe(expected);
      expect(automation.sampleAt("m", "t", "volume", at!)).toBe(expected);
    }
    expect(points[0]!.timeMs).toBe(200);
    expect(sampleAutomationPoints([], 1)).toBe(0);
  });

  it("snapshots edits and does not reuse an old lane after replacing it", () => {
    const { automation } = createMixProductionToolkit();
    const lane = {
      trackId: "t", target: "pan",
      points: [{ timeMs: 0, value: -1 }, { timeMs: 10, value: 1 }],
    };
    automation.setLane("m", lane);
    lane.points[0]!.timeMs = 20;
    automation.listLanes("m")[0]!.points[0]!.value = 1;
    expect(automation.sampleAt("m", "t", "pan", 5)).toBe(0);
    automation.setLane("m", lane);
    expect(automation.sampleAt("m", "t", "pan", 5)).toBe(1);
    expect(automation.sampleAt("other", "t", "pan", 5)).toBe(0);
  });

  it("enumerates lanes once but still samples the supplied engine for tracks, sends and buses", () => {
    const aux = defaultBus("aux", "Room");
    const send = defaultSend("t", aux.id, { preFader: true });
    const listLanes = vi.fn(() => [
      { trackId: "t", target: "volume", points: [] },
      { trackId: "t", target: `send:${send.id}:gain`, points: [] },
      { trackId: aux.id, target: `bus:${aux.id}:pan`, points: [] },
    ]);
    const sampleAt = vi.fn<MixAutomationEngine["sampleAt"]>((_, _track, target, timeMs) => {
      if (target === "volume") return timeMs === 0 ? 0 : -20;
      if (target === `send:${send.id}:gain`) return -20;
      if (target === `bus:${aux.id}:pan`) return -1;
      throw new Error("Unbound lane " + target);
    });
    const out = renderMixOffline({
      mixId: "m", sampleRate: 48_000, masterGainDb: 0, peakCeilingDb: 0,
      automation: { listLanes, sampleAt, setLane: () => {} },
      tracks: [{
        trackId: "t", left: new Float32Array([0.5, 0.5, 0.25]),
        right: new Float32Array([0.5]), gainDb: 12, pan: -1,
        solo: false, mute: false,
      }],
      buses: [{ ...aux, gainDb: 0 }], sends: [send],
    });
    expect(listLanes).toHaveBeenCalledTimes(1);
    expect(sampleAt).toHaveBeenCalledTimes(9);
    expect(out.left).toEqual(new Float32Array([0.55, 0.1, 0.05]));
    expect(out.right).toEqual(new Float32Array(3));
  });
});
