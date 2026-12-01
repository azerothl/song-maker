import { useEffect, useState } from "react";
import { previewTimestampedClip, TIMED_CLIP_PREVIEW_MS } from "../lib/exportMix";
import type { MixDoc, TimedClip } from "../lib/types";
import { t } from "../ui/i18n";
import { TakePreviewPlayer } from "./TakePreviewPlayer";

export function TimedClipPreview({ projectId, mix, clip }: { projectId: string; mix: MixDoc; clip: TimedClip }) {
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setAudioUrl(null);
    setFailed(false);
    void previewTimestampedClip(projectId, mix, clip, controller.signal).then((wav) => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(wav);
      setAudioUrl(url);
    }, () => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [projectId, mix, clip]);

  return (
    <div className="export-clip-audio">
      {failed && <p className="hint error" role="alert">{t("export.clips.previewFailed")}</p>}
      {!audioUrl && !failed && <p className="hint" role="status">{t("export.clips.previewLoading")}</p>}
      {audioUrl && (
        <>
          <TakePreviewPlayer audioPath={audioUrl} label={clip.filename} autoPlay />
          {clip.duration_ms > TIMED_CLIP_PREVIEW_MS && (
            <p className="hint">{t("export.clips.shortPreview")}</p>
          )}
        </>
      )}
    </div>
  );
}
