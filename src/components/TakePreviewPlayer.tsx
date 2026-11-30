import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { t } from "../ui/i18n";

export const TAKE_PREVIEW_PLAY_EVENT = "song-maker:take-preview-play";

/** Audition a take without changing the project's active generation or mix. */
export function TakePreviewPlayer({
  audioPath,
  label,
  start = 0,
  end,
  loop = false,
  volume = 1,
  autoPlay = false,
  onRangePlayed,
}: {
  audioPath: string;
  label: string;
  start?: number;
  end?: number;
  loop?: boolean;
  volume?: number;
  autoPlay?: boolean;
  onRangePlayed?: () => void;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const rangeRef = useRef({ start, end });
  rangeRef.current = { start, end };
  const [failedPath, setFailedPath] = useState<string | null>(null);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const url = /^(data:|blob:|https?:)/.test(audioPath) ? audioPath : convertFileSrc(audioPath);
    // Polling can replace the generation objects without changing their files.
    // Reassigning src in that case resets the media clock to zero (#379).
    if (audio.getAttribute("src") === url) return;
    const resume = !audio.paused && !audio.ended;
    const position = audio.currentTime;
    audio.pause();
    const loaded = () => {
      if (Number.isFinite(audio.duration)) {
        const range = rangeRef.current;
        const limit = Math.min(range.end ?? audio.duration, audio.duration);
        const desired = position >= range.start && position < limit ? position : range.start;
        audio.currentTime = Math.min(desired, Math.max(0, audio.duration - 0.01));
      }
      if (resume || autoPlay) void audio.play().catch(() => {});
    };
    audio.addEventListener("loadedmetadata", loaded, { once: true });
    audio.src = url;
    audio.load();
    return () => audio.removeEventListener("loadedmetadata", loaded);
  }, [audioPath, autoPlay]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = volume;
    if (audio.readyState > 0 && start < audio.duration &&
        (audio.currentTime < start || (end !== undefined && audio.currentTime >= end))) {
      audio.currentTime = start;
    }
  }, [start, end, volume]);

  useEffect(() => {
    const audio = audioRef.current;
    const stopOtherPreview = (event: Event) => {
      if ((event as CustomEvent).detail !== audioRef.current) audioRef.current?.pause();
    };
    window.addEventListener(TAKE_PREVIEW_PLAY_EVENT, stopOtherPreview);
    return () => {
      window.removeEventListener(TAKE_PREVIEW_PLAY_EVENT, stopOtherPreview);
      audio?.pause();
    };
  }, []);

  function reportRangePlayed(audio: HTMLAudioElement) {
    if (!onRangePlayed || end === undefined) return;
    const limit = Math.min(end, audio.duration);
    if (!(limit > start) || audio.currentTime < limit) return;
    const tolerance = Math.min(0.06, (limit - start) / 10);
    for (let i = 0; i < audio.played.length; i++) {
      if (audio.played.start(i) <= start + tolerance && audio.played.end(i) >= limit - tolerance) {
        onRangePlayed();
        return;
      }
    }
  }

  return (
    <div className="take-preview-player">
      <audio
        ref={audioRef}
        controls
        preload="metadata"
        aria-label={t("candidates.listenNamed", { name: label })}
        onPlay={() => {
          const audio = audioRef.current;
          if (audio && start < audio.duration &&
              (audio.currentTime < start || (end !== undefined && audio.currentTime >= end))) {
            audio.currentTime = start;
          }
          setFailedPath(null);
          window.dispatchEvent(new CustomEvent(TAKE_PREVIEW_PLAY_EVENT, { detail: audioRef.current }));
        }}
        onTimeUpdate={() => {
          const audio = audioRef.current;
          if (!audio || end === undefined || audio.currentTime < end) return;
          reportRangePlayed(audio);
          if (!loop) audio.pause();
          audio.currentTime = start;
        }}
        onEnded={() => {
          const audio = audioRef.current;
          if (audio) reportRangePlayed(audio);
          if (!audio || !loop || start >= audio.duration) return;
          audio.currentTime = start;
          void audio.play().catch(() => {});
        }}
        onError={() => setFailedPath(audioPath)}
      />
      {failedPath === audioPath && <p className="hint error" role="alert">{t("candidates.listenError")}</p>}
    </div>
  );
}
