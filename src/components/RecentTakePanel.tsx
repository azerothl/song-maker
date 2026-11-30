import { useState } from "react";
import type { GenerationSummary, ProjectDoc } from "../lib/types";
import { assignTakeOrdinals, resolveTakeTitle } from "../lib/versionHistory";
import { t } from "../ui/i18n";
import { CandidateCompare } from "./CandidateCompare";
import { TakePreviewPlayer } from "./TakePreviewPlayer";

export function RecentTakePanel({
  project, generations, busy, candidateCount, onCandidateCount, onGenerateBatch, onOpenStudio,
}: {
  project: ProjectDoc;
  generations: GenerationSummary[];
  busy: boolean;
  candidateCount: number;
  onCandidateCount: (count: number) => void;
  onGenerateBatch: (count: number) => Promise<void>;
  onOpenStudio: (id: string) => void;
}) {
  const [mode, setMode] = useState<"listen" | "compare" | null>(null);
  const ready = generations.filter((take) => take.state === "generated" && take.audioPath)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const latest = ready[ready.length - 1];
  if (!latest?.audioPath) return null;
  const ordinals = assignTakeOrdinals(generations);
  const labels = Object.fromEntries(ready.map(({ id }) => [
    id, resolveTakeTitle(id, ordinals.get(id) ?? 0, project.generationNames),
  ]));

  return (
    <section className="recent-take" aria-label={t("takes.latest")}>
      <div className="recent-take-row">
        <div><strong>{t("takes.latest")}</strong> <span className="hint">{labels[latest.id]}</span></div>
        <div className="btn-row">
          <button type="button" className="btn" aria-expanded={mode === "listen"}
            onClick={() => setMode(mode === "listen" ? null : "listen")}>{t("takes.listen")}</button>
          <button type="button" className="btn" aria-expanded={mode === "compare"} disabled={ready.length < 2}
            onClick={() => setMode(mode === "compare" ? null : "compare")}>{t("candidates.compare")}</button>
          <button type="button" className="btn" disabled={busy}
            onClick={() => onOpenStudio(latest.id)}>{t("takes.openStudio")}</button>
        </div>
      </div>
      {mode === "listen" && <TakePreviewPlayer key={latest.id} audioPath={latest.audioPath} label={labels[latest.id]} autoPlay />}
      {mode === "compare" && ready.length >= 2 && (
        <CandidateCompare
          generations={ready} activeId={project.activeGenerationId} busy={busy}
          candidateCount={candidateCount} onCandidateCount={onCandidateCount}
          onGenerateBatch={onGenerateBatch} onUse={onOpenStudio} onOpenStudio={onOpenStudio}
          takeLabels={labels} showHeading={false} initialOpen
        />
      )}
    </section>
  );
}
