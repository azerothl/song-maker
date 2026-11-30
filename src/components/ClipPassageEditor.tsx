import { useEffect, useState } from "react";
import { api } from "../lib/api";
import type { ClipPassageRequest, GenerationSummary, MixClip } from "../lib/types";
import { t } from "../ui/i18n";
import { TakePreviewPlayer } from "./TakePreviewPlayer";

export function ClipPassageEditor({
  projectId, mixId, clip, takes, takeLabels, playheadMs, busy, onReplace,
}: {
  projectId: string;
  mixId: string;
  clip: MixClip;
  takes: GenerationSummary[];
  takeLabels?: Record<string, string>;
  playheadMs: number;
  busy: boolean;
  onReplace: (request: ClipPassageRequest) => Promise<void>;
}) {
  const [generationId, setGenerationId] = useState(takes[0]?.id ?? "");
  const [targetMs, setTargetMs] = useState(0);
  const [alternateMs, setAlternateMs] = useState(0);
  const [durationMs, setDurationMs] = useState(Math.min(4000, clip.durationMs));
  const [length, setLength] = useState<{ id: string; duration: number | null }>();
  const [preview, setPreview] = useState(false);
  const [saved, setSaved] = useState(false);
  const take = takes.find((entry) => entry.id === generationId);
  const sourceLength = length?.id === generationId ? length.duration : undefined;
  const playheadOffset = Math.round(playheadMs) - clip.startMs;

  useEffect(() => {
    if (!generationId) return;
    let current = true;
    void api.generationAudioDuration(projectId, generationId).then(
      (duration) => { if (current) setLength({ id: generationId, duration }); },
      () => { if (current) setLength({ id: generationId, duration: null }); },
    );
    return () => { current = false; };
  }, [projectId, generationId]);

  const valid = !!take?.audioPath && sourceLength != null && targetMs >= 0 && alternateMs >= 0 &&
    durationMs >= 50 && targetMs + durationMs <= clip.durationMs && alternateMs + durationMs <= sourceLength;

  function editNumber(setValue: (value: number) => void, value: number) {
    setPreview(false);
    setSaved(false);
    setValue(Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);
  }

  return (
    <details className="clip-passage-editor">
      <summary>{t("passage.title")}</summary>
      <p className="hint">{t("passage.hint")}</p>
      <div className="take-range">
        <label>{t("passage.take")}
          <select value={generationId} disabled={busy} onChange={(event) => {
            setPreview(false);
            setSaved(false);
            setGenerationId(event.target.value);
          }}>
            {takes.map((option, index) =>
              <option key={option.id} value={option.id}>{takeLabels?.[option.id] ?? t("passage.takeNumber", { number: index + 1 })}</option>
            )}
          </select>
        </label>
        <label>{t("passage.target")}
          <input type="number" min={0} max={clip.durationMs} step={50} value={targetMs}
            disabled={busy} onChange={(event) => editNumber(setTargetMs, event.target.valueAsNumber)} />
        </label>
        <label>{t("passage.source")}
          <input type="number" min={0} max={sourceLength ?? undefined} step={50} value={alternateMs}
            disabled={busy} onChange={(event) => editNumber(setAlternateMs, event.target.valueAsNumber)} />
        </label>
        <label>{t("passage.duration")}
          <input type="number" min={50} step={50} value={durationMs}
            disabled={busy} onChange={(event) => editNumber(setDurationMs, event.target.valueAsNumber)} />
        </label>
      </div>
      {sourceLength === null && <p className="hint" role="status">{t("passage.unavailable")}</p>}
      {sourceLength != null && !valid && <p className="hint" role="status">{t("passage.bounds")}</p>}
      <div className="btn-row">
        <button type="button" className="btn" disabled={busy || playheadOffset < 0 || playheadOffset >= clip.durationMs}
          onClick={() => editNumber(setTargetMs, playheadOffset)}>{t("passage.usePlayhead")}</button>
        <button type="button" className="btn" disabled={!valid || busy} aria-expanded={preview}
          onClick={() => setPreview(!preview)}>{t("takes.listen")}</button>
        <button type="button" className="btn primary" disabled={!valid || busy}
          onClick={() => {
            setPreview(false);
            setSaved(false);
            void onReplace({
              mixId, trackId: clip.trackId, clipId: clip.id, sourceSha256: clip.sourceSha256,
              generationId, startMs: targetMs, durationMs, alternateStartMs: alternateMs,
            }).then(() => setSaved(true), () => {});
          }}>{t("passage.apply")}</button>
      </div>
      {preview && valid && take?.audioPath && (
        <TakePreviewPlayer audioPath={take.audioPath} label={takeLabels?.[take.id] ?? t("passage.take")}
          start={alternateMs / 1000} end={(alternateMs + durationMs) / 1000} autoPlay />
      )}
      {saved && <p className="hint" role="status">{t("passage.saved")}</p>}
    </details>
  );
}
