import { convertFileSrc } from "@tauri-apps/api/core";

const BIN_SECONDS = 0.25;

export type TakePreviewProfile = { duration: number; power: number[] };

/** Keep small RMS bins for a range preview and release the decoded take afterwards. */
export async function readTakePreviewProfile(path: string, signal: AbortSignal): Promise<TakePreviewProfile> {
  const url = /^(data:|blob:|https?:)/.test(path) ? path : convertFileSrc(path);
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(String(response.status));
  const context = new OfflineAudioContext(1, 1, 12000);
  const audio = await context.decodeAudioData(await response.arrayBuffer());
  const binFrames = Math.round(BIN_SECONDS * audio.sampleRate);
  const power = Array<number>(Math.ceil(audio.length / binFrames)).fill(0);
  for (let channel = 0; channel < audio.numberOfChannels; channel++) {
    const samples = audio.getChannelData(channel);
    for (let bin = 0; bin < power.length; bin++) {
      const from = bin * binFrames;
      const to = Math.min(audio.length, from + binFrames);
      let squared = 0;
      for (let frame = from; frame < to; frame++) squared += samples[frame] ** 2;
      power[bin] += squared / ((to - from) * audio.numberOfChannels);
    }
  }
  return { duration: audio.duration, power };
}

export function previewRms(profile: TakePreviewProfile, start: number, end: number): number {
  const first = Math.floor(start / BIN_SECONDS);
  const last = Math.ceil(end / BIN_SECONDS);
  let total = 0;
  let weight = 0;
  for (let index = first; index < last && index < profile.power.length; index++) {
    const overlap = Math.min(end, profile.duration, (index + 1) * BIN_SECONDS) -
      Math.max(start, index * BIN_SECONDS);
    if (overlap <= 0) continue;
    total += profile.power[index] * overlap;
    weight += overlap;
  }
  return weight > 0 ? Math.sqrt(total / weight) : 0;
}
