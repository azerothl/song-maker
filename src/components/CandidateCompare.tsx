import { confirmAction } from "../lib/confirmAction";
import {
  createCandidateComparer,
  type CandidateCompareView,
  type GenerationCandidate,
} from "@song-maker/score-engine";
import { useEffect, useMemo, useState } from "react";
import type { GenerationSummary } from "../lib/types";
import { candidateGenerateLabel } from "./candidateLabels";
import { ErrorNotice } from "./ErrorNotice";
import { t } from "../ui/i18n";
import { TakePreviewPlayer } from "./TakePreviewPlayer";
import { previewRms, readTakePreviewProfile, type TakePreviewProfile } from "../lib/takePreviewLevel";

type Props = {
  generations: GenerationSummary[];
  activeId: string | null | undefined;
  busy: boolean;
  candidateCount: number;
  onCandidateCount: (n: number) => void;
  onGenerateBatch: (count: number) => Promise<void>;
  onUse: (genId: string) => void;
  /** Readable take titles keyed by generation id (#133). */
  takeLabels?: Record<string, string>;
  /** Masque le titre intégré (ex. bloc replié dans Versions). */
  showHeading?: boolean;
  initialOpen?: boolean;
  onOpenStudio?: (genId: string) => void;
};

function toCandidate(
  g: GenerationSummary,
  takeLabels?: Record<string, string>,
): GenerationCandidate | null {
  if (!g.audioPath) return null;
  const title = takeLabels?.[g.id] ?? g.id;
  return {
    id: g.id,
    generationFolder: g.id,
    seed: g.seed,
    createdAt: g.createdAt,
    audioPath: g.audioPath,
    scoreAbcPath: g.hasScore ? "score.abc" : null,
    label: title,
  };
}

export function CandidateCompare({
  generations,
  activeId,
  busy,
  candidateCount,
  onCandidateCount,
  onGenerateBatch,
  onUse,
  takeLabels,
  showHeading = true,
  initialOpen = false,
  onOpenStudio,
}: Props) {
  const comparer = useMemo(() => createCandidateComparer(), []);
  const [view, setView] = useState<CandidateCompareView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState<number | null>(null);
  const [loop, setLoop] = useState(false);
  const [matchLevel, setMatchLevel] = useState(true);
  const [profiles, setProfiles] = useState<Record<string, TakePreviewProfile>>({});
  const candidates = view?.candidates;

  const ready = generations.filter((g) => g.state === "generated" && g.audioPath);
  const selectedTake = view?.candidates.find((c) => c.id === view.selectedId);

  function openFromReady() {
    setError(null);
    const entries = ready
      .slice(-Math.max(2, Math.min(4, ready.length)))
      .map((g) => toCandidate(g, takeLabels))
      .filter((c): c is GenerationCandidate => c !== null);
    try {
      const next = comparer.openCompare(entries);
      const first = next.candidates.find((candidate) => candidate.id === activeId) ?? next.candidates[0];
      setView(initialOpen && first ? comparer.select(next, first.id) : next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    if (initialOpen) openFromReady();
    // Open the current snapshot when entering the comparison.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialOpen]);

  useEffect(() => {
    if (!candidates?.length) return;
    const controller = new AbortController();
    setProfiles({});
    void (async () => {
      const result: Record<string, TakePreviewProfile> = {};
      for (const candidate of candidates) {
        if (controller.signal.aborted) return;
        try {
          result[candidate.id] = await readTakePreviewProfile(candidate.audioPath, controller.signal);
        } catch {
          // A candidate can still use the ordinary player if analysis is unavailable.
        }
      }
      if (!controller.signal.aborted) setProfiles(result);
    })();
    return () => controller.abort();
  }, [candidates]);

  const durations = (candidates ?? []).map((candidate) => profiles[candidate.id]?.duration ?? Infinity);
  const sharedDuration = Math.min(...durations);
  const rangeStart = Number.isFinite(sharedDuration) ? Math.min(start, Math.max(0, sharedDuration - 0.1)) : start;
  const rangeEnd = Math.min(end ?? Infinity, sharedDuration);
  const validRange = rangeEnd > rangeStart;
  const levels = validRange && Number.isFinite(rangeEnd) && matchLevel
    ? (candidates ?? []).map(({ id }) => profiles[id] ? previewRms(profiles[id], rangeStart, rangeEnd) : 0)
    : [];
  const selectedLevel = levels[candidates?.findIndex(({ id }) => id === selectedTake?.id) ?? -1] ?? 0;
  const matched = levels.length > 1 && levels.every((level) => level > 0.0001);
  const volume = matched && selectedLevel > 0 ? Math.min(...levels) / selectedLevel : 1;

  return (
    <div className="candidate-compare">
      {showHeading && (
        <div className="candidate-compare-header">
          <h2>{t("candidates.title")}</h2>
          <p className="hint">{t("candidates.hint")}</p>
        </div>
      )}

      <div className="candidate-controls">
        <label>
          {t("candidates.count")}
          <select
            value={candidateCount}
            disabled={busy}
            onChange={(e) => onCandidateCount(Number(e.target.value))}
          >
            {[1, 2, 3, 4].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn"
          disabled={busy || candidateCount < 1}
          onClick={() => void onGenerateBatch(candidateCount)}
        >
          {candidateGenerateLabel(candidateCount)}
        </button>
        {!initialOpen && <button
          type="button"
          className="btn"
          disabled={ready.length < 2}
          onClick={openFromReady}
        >
          {t("candidates.compare")}
        </button>}
      </div>

      {error && <ErrorNotice message={error} />}

      {view && (
        <ul className="candidate-list">
          {view.candidates.map((c) => {
            const selected = view.selectedId === c.id;
            const active = activeId === c.id;
            return (
              <li key={c.id} className={selected ? "selected" : undefined}>
                <span>
                  {c.label ?? c.id}
                  {active && (
                    <em className="gen-active"> · {t("versions.activeBadge")}</em>
                  )}
                </span>
                <div className="btn-row">
                  <button
                    type="button"
                    className={selected ? "btn active" : "btn"}
                    aria-pressed={selected}
                    onClick={() => setView(comparer.select(view, c.id))}
                  >
                    {t("candidates.select")}
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    disabled={busy || (active && !onOpenStudio)}
                    onClick={async () => {
                      if (onOpenStudio) onOpenStudio(c.id);
                      else if (!active && (await confirmAction(t("generations.useHint"), t("generations.use")))) onUse(c.id);
                    }}
                  >
                    {t(onOpenStudio ? "takes.openStudio" : "generations.use")}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {view && view.selectedId && (
        <div>
        <p className="hint">
          {t(onOpenStudio ? "takes.listening" : "candidates.selected", {
            id:
              view.candidates.find((c) => c.id === view.selectedId)?.label ??
              view.selectedId,
          })}
        </p>
        <div className="take-range">
          <label>{t("takes.rangeStart")}
            <input type="number" min={0} step={0.25} value={start}
              onChange={(event) => setStart(Math.max(0, event.target.valueAsNumber || 0))} />
          </label>
          <label>{t("takes.rangeEnd")}
            <input type="number" min={0} step={0.25} value={end ?? ""}
              placeholder={Number.isFinite(sharedDuration) ? sharedDuration.toFixed(1) : undefined}
              onChange={(event) => setEnd(Number.isFinite(event.target.valueAsNumber) ? event.target.valueAsNumber : null)} />
          </label>
          <label><input type="checkbox" checked={loop} onChange={(event) => setLoop(event.target.checked)} /> {t("takes.loop")}</label>
          <label><input type="checkbox" checked={matchLevel} onChange={(event) => setMatchLevel(event.target.checked)} /> {t("takes.matchLevel")}</label>
        </div>
        {!validRange && <p className="hint" role="status">{t("takes.invalidRange")}</p>}
        {selectedTake && validRange && (
          <TakePreviewPlayer audioPath={selectedTake.audioPath} label={selectedTake.label ?? selectedTake.id}
            start={rangeStart} end={Number.isFinite(rangeEnd) ? rangeEnd : undefined} loop={loop} volume={volume} />
        )}
        </div>
      )}
      {view && !view.selectedId && (
        <p className="hint">{t("candidates.noAutoWinner")}</p>
      )}
    </div>
  );
}
