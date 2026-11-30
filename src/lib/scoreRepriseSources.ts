import type { SheetsageAudioSource } from "@song-maker/sheetsage";
import { t } from "../ui/i18n";
import type { PlaybackSources } from "./types";

export function scoreRepriseSources(playback: PlaybackSources | null): SheetsageAudioSource[] {
  if (!playback) return [];

  const tracks: SheetsageAudioSource[] = playback.stems
    .filter((track) => track.role.toLowerCase() !== "midi" && track.path.trim())
    .map((track) => ({
      kind: "user_track",
      id: track.trackId,
      label: t("sheetsage.source.trackFile", { track: track.name }),
      path: track.path,
    }));

  if (tracks.length > 0) {
    return [{ kind: "mixdown", id: "mixdown", label: t("sheetsage.source.mixdown") }, ...tracks];
  }
  if (playback.generationWav?.trim()) {
    return [{
      kind: "mixdown",
      id: "mixdown",
      label: t("sheetsage.source.currentTake"),
      path: playback.generationWav,
    }];
  }
  return [];
}
