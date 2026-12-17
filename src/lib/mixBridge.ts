import {
  convertFileSrc,
} from "@tauri-apps/api/core";
import { placeClipsOnTimeline, type MixProductionToolkit, type MixRenderResult } from "@song-maker/mix-production";
import type { MixDoc, PlaybackSources } from "./types";
import {
  bakeMixPcmCore,
  mixNeedsClipProcessingBakeCore,
  type DecodedStem,
  type MixBakeRouting,
} from "./mixBakeCore";
import {
  getProductionOverlay,
  getProductionTempoBpm,
  getProductionToolkit,
  productionIsActive,
  type ProductionOverlay,
} from "./productionState";

export type { DecodedStem };

/** True when clip placement needs the offline bake path (stretch / takes). */
export function mixNeedsClipProcessingBake(mix: MixDoc | null | undefined): boolean {
  return mixNeedsClipProcessingBakeCore(mix, getProductionTempoBpm());
}

async function decodeStemFile(
  ctx: AudioContext,
  absolutePath: string,
): Promise<{ left: Float32Array; right: Float32Array; sampleRate: number }> {
  const url = convertFileSrc(absolutePath);
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Lecture stem impossible (${resp.status}).`);
  }
  const bytes = await resp.arrayBuffer();
  const buffer = await ctx.decodeAudioData(bytes.slice(0));
  const left = new Float32Array(buffer.getChannelData(0));
  const right =
    buffer.numberOfChannels > 1
      ? new Float32Array(buffer.getChannelData(1))
      : new Float32Array(left);
  return { left, right, sampleRate: buffer.sampleRate };
}

/** Decode all stems for a mix (paths from playback_sources). */
export async function decodeMixStems(
  sources: PlaybackSources,
  mix: MixDoc,
  options?: { prepareExport?: boolean },
): Promise<{ stems: DecodedStem[]; sampleRate: number; renderMix: MixDoc }> {
  if (sources.mode !== "stems" || sources.stems.length === 0) {
    throw new Error("Pas de stems à mixer.");
  }
  const ctx = new AudioContext({ sampleRate: mix.sampleRate || 48_000 });
  try {
    const stems: DecodedStem[] = [];
    const placed = new Set<string>();
    for (const stem of sources.stems) {
      const paths = stem.sourcePaths;
      const track = mix.tracks.find(t => t.id === stem.trackId);
      const active = track?.clips.filter(c => c.takeActive !== false && c.sourcePath) ?? [];
      // A stale playback snapshot may still include a now-inactive recording.
      if (options?.prepareExport && !active.length && track?.clips.some(c => c.sourcePath)) {
        continue;
      }
      if (!paths || !active.length) {
        stems.push({ trackId: stem.trackId, ...await decodeStemFile(ctx, stem.path) });
        continue;
      }

      // Resolve the current selection even if it changed after playback_sources.
      const files = new Map<string, Awaited<ReturnType<typeof decodeStemFile>>>();
      for (const clip of active) {
        if (files.has(clip.sourcePath)) continue;
        const path = paths[clip.sourcePath];
        if (!path) throw new Error(`Source audio introuvable : ${clip.sourcePath}`);
        files.set(clip.sourcePath, await decodeStemFile(ctx, path));
        if (!options?.prepareExport) break;
      }
      const first = files.get(active[0].sourcePath)!;
      if (files.size === 1) {
        stems.push({ trackId: stem.trackId, ...first });
        continue;
      }
      // Assemble distinct recordings before track inserts. Clear placements only
      // on the render copy so the shared bake cannot apply offsets or fades twice.
      const { left, right } = placeClipsOnTimeline(first.left, first.right, active.map(clip => ({
        ...clip, source: files.get(clip.sourcePath)!,
      })), ctx.sampleRate, { projectTempoBpm: mix.tempoMap?.[0]?.quarterBpm ?? null });
      stems.push({ trackId: stem.trackId, left, right, sampleRate: ctx.sampleRate });
      placed.add(stem.trackId);
    }
    const renderMix = placed.size
      ? { ...mix, tracks: mix.tracks.map(track => placed.has(track.id) ? { ...track, clips: [] } : track) }
      : mix;
    return { stems, sampleRate: ctx.sampleRate, renderMix };
  } finally {
    await ctx.close();
  }
}

function routingFromOverlay(): MixBakeRouting {
  const overlay = getProductionOverlay();
  return {
    buses: overlay?.buses,
    sends: overlay?.sends,
    trackGroupIds: overlay?.trackGroupIds,
  };
}

/**
 * Shared bake: place clips → production DSP → §10.5 sum.
 * Used by Web Audio playback (baked buffer) and offline export.
 */
export function bakeMixPcm(
  mix: MixDoc,
  stems: DecodedStem[],
  toolkit: MixProductionToolkit = getProductionToolkit(),
  options?: { tempoBpm?: number | null },
): MixRenderResult {
  const tempo = options?.tempoBpm ?? getProductionTempoBpm();
  return bakeMixPcmCore(mix, stems, toolkit, routingFromOverlay(), {
    tempoBpm: tempo,
    projectTempoBpm: tempo,
  });
}

export function float32ToLeBuffer(pcm: Float32Array): Uint8Array {
  return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
}

export function float32ToLeBytes(pcm: Float32Array): number[] {
  return Array.from(float32ToLeBuffer(pcm));
}

/** undefined uses the current Studio state; null means a saved project without an overlay. */
export function shouldUseProductionExport(
  mix?: MixDoc | null,
  savedOverlay?: ProductionOverlay | null,
): boolean {
  return productionIsActive(savedOverlay) || mixNeedsClipProcessingBakeCore(
    mix,
    savedOverlay === undefined ? getProductionTempoBpm() : null,
    "export",
  );
}
