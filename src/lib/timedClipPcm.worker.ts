import { placeClipsOnTimeline, type ClipPlacement } from "@song-maker/mix-production";

export type TimedClipPcmRequest = {
  left: Float32Array;
  right: Float32Array | null;
  clip: ClipPlacement;
  sampleRate: number;
  projectTempoBpm?: number;
  limitMs: number;
};

export type TimedClipPcmResponse = { pcm: ArrayBuffer } | { error: string };

self.onmessage = ({ data }: MessageEvent<TimedClipPcmRequest>) => {
  try {
    const { left, right, clip, sampleRate, projectTempoBpm, limitMs } = data;
    const placed = placeClipsOnTimeline(left, right ?? left, [clip], sampleRate, { projectTempoBpm });
    const frames = Math.min(placed.frameCount, Math.round(limitMs * sampleRate / 1000));
    const pcm = new Float32Array(2 * frames);
    for (let frame = 0; frame < frames; frame++) {
      pcm[2 * frame] = placed.left[frame]!;
      pcm[2 * frame + 1] = placed.right[frame]!;
    }
    const response: TimedClipPcmResponse = { pcm: pcm.buffer };
    self.postMessage(response, { transfer: [pcm.buffer] });
  } catch (error) {
    const response: TimedClipPcmResponse = { error: error instanceof Error ? error.message : String(error) };
    self.postMessage(response);
  }
};
