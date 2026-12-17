import {
  bakeAlignedStems,
  placeClipsOnTimeline,
  type MixTrackRenderInput,
} from "@song-maker/mix-production";
import { api } from "./api";
import { ensureMixArrangement } from "./musicalTime";
import { fetchDecode } from "./playback";
import type { TimedClipPcmRequest, TimedClipPcmResponse } from "./timedClipPcm.worker";
import { t } from "../ui/i18n";
import {
  bakeMixPcm,
  decodeMixStems,
  float32ToLeBytes,
  float32ToLeBuffer,
  shouldUseProductionExport,
  type DecodedStem,
} from "./mixBridge";
import {
  getProductionOverlay,
  loadProductionOverlay,
  normalizeProductionOverlay,
  type ProductionOverlay,
  getProductionTempoBpm,
  getProductionToolkit,
} from "./productionState";
import { bakeMixPcmCore } from "./mixBakeCore";
import { createToolkitFromProductionOverlay } from "./productionToolkitSnapshot";
import type { MixDoc, PlaybackSources, ProjectDoc, TimedClip } from "./types";
import type { ScoreDocument } from "./score";
import { hasArrangementMidi, renderMidiMixStems } from "./midiMixRender";
import {
  buildPortablePackagePlan,
  formatBytes,
  type PortablePackagePlan,
} from "./projectPackage";

function hasActiveRecording(track: MixDoc["tracks"][number]): boolean {
  return track.clips.some(clip => clip.takeActive !== false && clip.sourcePath);
}

/** Restore a stored tempo only when a legacy mix needs it, without switching Studio. */
async function withSavedTempo(
  projectId: string,
  mix: MixDoc,
  overlay: ProductionOverlay | null,
): Promise<MixDoc> {
  if (mix.tempoMap?.length) return mix;
  const followsTempo = mix.tracks.some(track => track.clips.some(clip =>
    clip.takeActive !== false && clip.processingEnabled !== false && clip.followProjectTempo,
  ));
  const syncedDelay = Object.values(overlay?.effectsByTrack ?? {}).some(slots =>
    slots.some(({ enabled, kind, params }) => enabled && kind === "delay" &&
      (params.sync === true || params.sync === 1) &&
      !(typeof params.tempoBpm === "number" && params.tempoBpm > 0)),
  );
  if (!followsTempo && !syncedDelay) return mix;

  // open_project reads the project document; it does not change the app store.
  const { tempoBpm } = await api.openProject(projectId);
  return tempoBpm != null && Number.isFinite(tempoBpm) && tempoBpm > 0
    ? ensureMixArrangement(mix, tempoBpm)
    : mix;
}

/** Quick export can target a different project than the one open in Studio. */
export async function exportSavedProjectWav(projectId: string): Promise<string> {
  const savedMix = await api.loadMix(projectId);
  if (!savedMix) return api.exportAudio(projectId, "wav");

  // Decide from the exported project, not the one currently open in Studio.
  const disk = await api.loadProductionOverlayDisk(projectId, savedMix.id).catch(() => null);
  const savedOverlay = disk
    ? normalizeProductionOverlay(disk, savedMix.id)
    : loadProductionOverlay(savedMix.id, projectId);
  const mix = await withSavedTempo(projectId, savedMix, savedOverlay);
  const needsInstrumentOrPlugin = mix.vst3MasterInsert?.enabled || mix.tracks.some(
    track => track.role === "midi" || track.vst3Effects?.some(effect => effect.enabled),
  );
  if (!needsInstrumentOrPlugin && !shouldUseProductionExport(mix, savedOverlay)) {
    return api.exportAudio(projectId, "wav");
  }
  // A MIDI-only arrangement has no WAV stems for playback_sources to resolve.
  const sources = mix.tracks.some(hasActiveRecording)
    ? await api.playbackSources(projectId)
    : null;
  return exportProjectAudio(projectId, "wav", mix, sources, { savedOverlay });
}

/**
 * Export using the shared mix-production bake when a production overlay is
 * active (matches Web Audio bake). Otherwise falls back to the Rust §10.5 path.
 */
export async function exportProjectAudio(
  projectId: string,
  format: "wav" | "flac" | "mp3",
  mix: MixDoc | null,
  sources: PlaybackSources | null,
  options?: {
    bitDepth?: 16 | 24;
    bitrateKbps?: 128 | 192 | 320;
    pack?: "folder" | "zip";
    score?: ScoreDocument | null;
    savedOverlay?: ProductionOverlay | null;
  },
): Promise<string> {
  const score = options?.score === undefined && mix?.tracks.some(track => track.role === "midi")
    ? await api.loadScore(projectId) as ScoreDocument | null
    : options?.score ?? null;
  const midiEnabled = hasArrangementMidi(mix, score);
  const vst3Enabled = mix?.vst3MasterInsert?.enabled === true;
  const vst3TrackEnabled = Boolean(
    mix?.tracks.some((track) => track.vst3Effects?.some((effect) => effect.enabled)),
  );
  if (
    (vst3Enabled || vst3TrackEnabled) &&
    (!mix || (!midiEnabled && (!sources || sources.mode !== "stems" || sources.stems.length === 0)))
  ) {
    throw new Error(
      "Pour appliquer l’effet VST3, séparez d’abord la prise en pistes dans Production.",
    );
  }
  const needsBake = shouldUseProductionExport(mix, options?.savedOverlay);
  const hasStems = sources?.mode === "stems" && sources.stems.length > 0;
  const needsPcm = needsBake || vst3Enabled || vst3TrackEnabled || midiEnabled;
  if (needsPcm && mix) {
    // An absent active recording must not be replaced by a generation or a silent stem.
    const available = new Set(hasStems ? sources.stems.map(stem => stem.trackId) : []);
    const anySolo = mix.tracks.some(track => track.solo);
    const missing = mix.tracks.find(track =>
      !track.mute && (!anySolo || track.solo) && hasActiveRecording(track) && !available.has(track.id),
    );
    if (missing) throw new Error(t("export.clips.sourceMissing", { name: missing.name }));
  }
  if (needsPcm && mix && (midiEnabled || hasStems)) {
    const { stems, sampleRate, renderMix } = await prepareMixRenderSources(mix, sources, score);
    const processedStems = await processTrackVst3Effects(renderMix, stems);
    const overlay = options?.savedOverlay;
    const baked = overlay === undefined
      ? bakeMixPcm(renderMix, processedStems)
      : bakeMixPcmCore(renderMix, processedStems, createToolkitFromProductionOverlay(overlay), overlay ?? {});
    const renderSampleRate = mix.sampleRate || sampleRate;
    const vst3Processed = vst3Enabled
      ? await api.vst3ProcessPcm({
          path: mix.vst3MasterInsert!.pluginPath,
          parameters: mix.vst3MasterInsert!.parameters,
          pluginStateB64: mix.vst3MasterInsert!.stateB64,
          sampleRate: renderSampleRate,
          peakCeilingDb: mix.peakCeilingDb ?? -1,
          pcmLe: float32ToLeBytes(baked.pcm),
        })
      : null;
    return api.exportPcmAudio(projectId, {
      format,
      pcmLe: vst3Processed?.pcmLe ?? float32ToLeBuffer(baked.pcm),
      sampleRate: renderSampleRate,
      channels: 2,
      peakTrimDb: baked.peakTrimDb + (vst3Processed?.peakTrimDb ?? 0),
      renderPath: vst3Enabled || vst3TrackEnabled
        ? `mix-production-ts/vst3/${baked.path}`
        : `mix-production-ts/${baked.path}`,
      matchMode: "approximate",
      bitDepth: options?.bitDepth,
      bitrateKbps: options?.bitrateKbps,
      pack: options?.pack,
    });
  }
  return api.exportAudio(projectId, format, {
    bitDepth: options?.bitDepth,
    bitrateKbps: options?.bitrateKbps,
    pack: options?.pack,
  });
}

/** Shared audio/MIDI input for exports and the assistant's measured summaries. */
export async function prepareMixRenderSources(
  mix: MixDoc, sources: PlaybackSources | null, score: ScoreDocument | null,
): Promise<{ stems: DecodedStem[]; sampleRate: number; renderMix: MixDoc }> {
  let renderMix = mix;
  let stems: DecodedStem[] = [];
  if (sources?.mode === "stems" && sources.stems.length) {
    ({ stems, renderMix } = await decodeMixStems(sources, mix, { prepareExport: true }));
  } else if (sources?.mode === "generation" && sources.generationWav) {
    const id = "generation-mix-source";
    renderMix = { ...mix, tracks: [...mix.tracks, {
      id, role: "mix", name: sources.label, gainDb: 0, pan: 0,
      mute: false, solo: false, locked: false, aiSeparated: false, clips: [],
    }] };
    stems = (await decodeMixStems({ ...sources, mode: "stems", stems: [{
      trackId: id, name: sources.label, role: "mix", path: sources.generationWav,
    }] }, mix)).stems;
  }
  stems.push(...await renderMidiMixStems(mix, score));
  if (!stems.length) throw new Error("Ajoutez une piste audio ou des notes MIDI avant d’exporter.");
  return { stems, sampleRate: mix.sampleRate || 48_000, renderMix };
}

export async function processTrackVst3Effects(
  mix: MixDoc,
  stems: DecodedStem[],
): Promise<DecodedStem[]> {
  const result: DecodedStem[] = [];
  for (const stem of stems) {
    let current = stem;
    const effects = (mix.tracks.find((track) => track.id === stem.trackId)?.vst3Effects ?? [])
      .filter((effect) => effect.enabled);
    for (const effect of effects) {
      const frames = Math.min(current.left.length, current.right.length);
      const interleaved = new Float32Array(frames * 2);
      for (let frame = 0; frame < frames; frame += 1) {
        interleaved[frame * 2] = current.left[frame] ?? 0;
        interleaved[frame * 2 + 1] = current.right[frame] ?? 0;
      }
      const processed = await api.vst3ProcessPcm({
        path: effect.pluginPath,
        parameters: effect.parameters,
        pluginStateB64: effect.stateB64,
        sampleRate: current.sampleRate || mix.sampleRate || 48_000,
        peakCeilingDb: 0,
        pcmLe: float32ToLeBytes(interleaved),
      });
      const bytes = Uint8Array.from(processed.pcmLe);
      if (bytes.byteLength === 0 || bytes.byteLength % 8 !== 0) {
        throw new Error("Le rendu de l’effet VST3 a produit un audio stéréo invalide.");
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const outLeft = new Float32Array(bytes.byteLength / 8);
      const outRight = new Float32Array(bytes.byteLength / 8);
      for (let frame = 0; frame < outLeft.length; frame += 1) {
        outLeft[frame] = view.getFloat32(frame * 8, true);
        outRight[frame] = view.getFloat32(frame * 8 + 4, true);
      }
      current = { ...current, left: outLeft, right: outRight };
    }
    result.push(current);
  }
  return result;
}

function tracksToRenderInput(
  mix: MixDoc,
  stems: DecodedStem[],
): MixTrackRenderInput[] {
  const sampleRate = mix.sampleRate || stems[0]?.sampleRate || 48000;
  const byId = new Map(stems.map((s) => [s.trackId, s]));
  return mix.tracks.map((track) => {
    const src = byId.get(track.id);
    const empty = new Float32Array(1);
    const left = src?.left ?? empty;
    const right = src?.right ?? empty;
    const clips =
      track.clips.length > 0
        ? track.clips
        : [
            {
              startMs: 0,
              offsetMs: 0,
              durationMs: Math.round((left.length / sampleRate) * 1000),
              fadeInMs: 0,
              fadeOutMs: 0,
              gainDb: 0,
            },
          ];
    const placed = placeClipsOnTimeline(left, right, clips, sampleRate);
    return {
      trackId: track.id,
      left: placed.left,
      right: placed.right,
      gainDb: track.gainDb,
      pan: track.pan,
      mute: track.mute,
      solo: track.solo,
    };
  });
}

export type StemExportOptions = {
  format: "wav" | "flac";
  selectedTrackIds: string[];
  includeMaster?: boolean;
  sampleRate?: number;
  bitDepth?: 16 | 24;
  score?: ScoreDocument | null;
};

/**
 * Export aligned stems (and optional master) sharing origin t=0 / equal length.
 */
export async function exportAlignedStems(
  projectId: string,
  mix: MixDoc,
  sources: PlaybackSources,
  opts: StemExportOptions,
): Promise<string[]> {
  const score = opts.score === undefined ? await api.loadScore(projectId) as ScoreDocument | null : opts.score;
  if ((sources.mode !== "stems" || sources.stems.length === 0) && !hasArrangementMidi(mix, score)) {
    throw new Error("Pas de pistes à exporter.");
  }
  const { stems, sampleRate, renderMix } = await prepareMixRenderSources(mix, sources, score);
  const processedStems = await processTrackVst3Effects(mix, stems);
  const toolkit = getProductionToolkit();
  const overlay = getProductionOverlay();
  const baked = bakeAlignedStems({
    mixId: mix.id,
    sampleRate: opts.sampleRate || mix.sampleRate || sampleRate,
    masterGainDb: mix.masterGainDb,
    peakCeilingDb: mix.peakCeilingDb,
    tracks: tracksToRenderInput(renderMix, processedStems),
    trackMeta: mix.tracks.map((t) => ({
      trackId: t.id,
      role: t.role,
      name: t.name,
    })),
    selectedTrackIds: opts.selectedTrackIds,
    includeMaster: opts.includeMaster ?? false,
    automation: toolkit.automation,
    effects: toolkit.effects,
    sidechain: toolkit.sidechain,
    buses: overlay?.buses,
    sends: overlay?.sends,
    trackGroupIds: overlay?.trackGroupIds,
    tempoBpm: getProductionTempoBpm(),
  });

  const paths: string[] = [];
  for (const stem of baked.stems) {
    const path = await api.exportPcmAudio(projectId, {
      format: opts.format,
      pcmLe: float32ToLeBuffer(stem.pcm),
      sampleRate: baked.sampleRate,
      channels: 2,
      peakTrimDb: stem.peakTrimDb,
      renderPath: `mix-production-ts/stem/${stem.fileStem}`,
      matchMode: "approximate",
      fileStem: `stem-${stem.fileStem}`,
      bitDepth: opts.bitDepth,
    });
    paths.push(path);
  }
  if (baked.master) {
    const vst3Master =
      mix.vst3MasterInsert?.enabled === true
        ? await api.vst3ProcessPcm({
            path: mix.vst3MasterInsert.pluginPath,
            parameters: mix.vst3MasterInsert.parameters,
            pluginStateB64: mix.vst3MasterInsert.stateB64,
            sampleRate: baked.sampleRate,
            peakCeilingDb: mix.peakCeilingDb ?? -1,
            pcmLe: float32ToLeBytes(baked.master.pcm),
          })
        : null;
    const path = await api.exportPcmAudio(projectId, {
      format: opts.format,
      pcmLe: vst3Master?.pcmLe ?? float32ToLeBuffer(baked.master.pcm),
      sampleRate: baked.sampleRate,
      channels: 2,
      peakTrimDb:
        baked.master.peakTrimDb + (vst3Master?.peakTrimDb ?? 0),
      renderPath: vst3Master
        ? `mix-production-ts/vst3/stem/master`
        : `mix-production-ts/stem/master`,
      matchMode: "approximate",
      fileStem: "stem-master",
    });
    paths.push(path);
  }
  return paths;
}

export const TIMED_CLIP_PREVIEW_MS = 10_000;
const TIMED_CLIP_SAMPLE_RATE = 48_000;

/** Keep the same clip tempo and pitch processing used by Studio playback. */
async function renderTimedClipPcm(
  context: BaseAudioContext, entry: TimedClip, projectTempoBpm: number | undefined, limitMs: number, signal?: AbortSignal,
): Promise<string> {
  const { path, clip } = entry.processing!;
  if (!path) throw new Error(t("export.clips.sourceMissing", { name: entry.filename }));
  signal?.throwIfAborted();
  const source = await fetchDecode(context, path);
  signal?.throwIfAborted();

  // Rendering the original clip before taking its prefix preserves the export's
  // stretch context and fade timing. Run that work off the UI thread.
  const worker = new Worker(new URL("./timedClipPcm.worker.ts", import.meta.url), { type: "module" });
  let cancel: (() => void) | undefined;
  try {
    const pcm = await new Promise<ArrayBuffer>((resolve, reject) => {
      cancel = () => reject(signal?.reason);
      signal?.addEventListener("abort", cancel, { once: true });
      worker.onmessage = ({ data }: MessageEvent<TimedClipPcmResponse>) => {
        if ("error" in data) reject(new Error(data.error));
        else resolve(data.pcm);
      };
      worker.onerror = (error) => reject(new Error(error.message));
      worker.onmessageerror = () => reject(new Error(t("export.clips.previewFailed")));
      const left = source.getChannelData(0).slice();
      const right = source.numberOfChannels > 1 ? source.getChannelData(1).slice() : null;
      const request: TimedClipPcmRequest = {
        left, right, clip: { ...clip, startMs: 0 }, sampleRate: context.sampleRate, projectTempoBpm, limitMs,
      };
      worker.postMessage(request, right ? [left.buffer, right.buffer] : [left.buffer]);
    });
    signal?.throwIfAborted();
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => resolve(String(reader.result).split(",", 2)[1]!);
      reader.readAsDataURL(new Blob([pcm]));
    });
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
    worker.terminate();
  }
}

export async function exportTimestampedClips(projectId: string, mix: MixDoc, clips: TimedClip[]): Promise<string> {
  const processed: Record<string, string> = {};
  const transformed = clips.filter(clip => clip.processing);
  if (transformed.length) {
    const context = new OfflineAudioContext(2, 1, TIMED_CLIP_SAMPLE_RATE);
    const projectTempoBpm = getProductionTempoBpm() ?? mix.tempoMap?.[0]?.quarterBpm;
    for (const clip of transformed) {
      processed[clip.filename] = await renderTimedClipPcm(context, clip, projectTempoBpm, clip.duration_ms);
    }
  }
  return api.exportTimedClips(projectId, mix.id, clips, processed);
}

export async function previewTimestampedClip(projectId: string, mix: MixDoc, clip: TimedClip, signal?: AbortSignal): Promise<Blob> {
  const projectTempoBpm = getProductionTempoBpm() ?? mix.tempoMap?.[0]?.quarterBpm;
  const processed = clip.processing
    ? await renderTimedClipPcm(new OfflineAudioContext(2, 1, TIMED_CLIP_SAMPLE_RATE), clip, projectTempoBpm, TIMED_CLIP_PREVIEW_MS, signal)
    : null;
  signal?.throwIfAborted();
  const wav = await api.previewTimedClip(projectId, mix.id, clip, processed);
  return new Blob([wav], { type: "audio/wav" });
}

export async function planPortablePackage(
  project: ProjectDoc,
): Promise<PortablePackagePlan> {
  const inventory = await api.listProjectPackageInventory(project.id);
  return buildPortablePackagePlan({
    projectId: project.id,
    title: project.title,
    inventory,
  });
}

export async function exportPortablePackage(
  projectId: string,
): Promise<{ path: string; plan: PortablePackagePlan }> {
  const overlay = getProductionOverlay();
  if (overlay) {
    await api.saveProductionOverlay(projectId, overlay.mixId, overlay);
  }
  const result = await api.exportProjectPackage(projectId);
  return {
    path: result.path,
    plan: result.plan,
  };
}

export { formatBytes };
