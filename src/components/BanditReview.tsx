import { useEffect, useId, useRef, useState } from "react";
import { api } from "../lib/api";
import { formatMs } from "../lib/productionTimeFormat";
import type { BanditReclassification, BanditRole, BanditStem, BanditSuggestion, MixClip, MixTrack, PlaybackSources } from "../lib/types";
import { t } from "../ui/i18n";
import { AnchoredPopin } from "./AnchoredPopin";
import { PopinCloseButton } from "./PopinCloseButton";
import { TakePreviewPlayer } from "./TakePreviewPlayer";

const roles: BanditRole[] = ["speech", "music", "sfx"];
const auditionRoles = ["original", ...roles] as const;
type AuditionRole = (typeof auditionRoles)[number];
type Analysis = { version: string; passages: BanditSuggestion[] | null };

function intactClip(track: MixTrack | undefined, durationMs: number): MixClip | undefined {
  if (!track || track.locked || track.clips.length !== 1) return;
  const [clip] = track.clips;
  if (clip.offsetMs !== 0 || clip.durationMs !== durationMs || clip.takeActive === false) return;
  if (clip.processingEnabled !== false && (clip.followProjectTempo || (clip.timeStretchRatio ?? 1) !== 1 || (clip.pitchSemitones ?? 0) !== 0)) return;
  return clip;
}

export function BanditReview({ group, projectId, mixId, tracks, sources, playheadMs, busy, onReclassify }: {
  group: BanditStem;
  projectId: string;
  mixId: string;
  tracks: MixTrack[];
  sources?: PlaybackSources | null;
  playheadMs: number;
  busy: boolean;
  onReclassify: (request: BanditReclassification) => Promise<void>;
}) {
  const titleId = useId();
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const suggestionTitle = useRef<HTMLHeadingElement>(null);
  const [open, setOpen] = useState(false);
  const [startMs, setStartMs] = useState(0);
  const [endMs, setEndMs] = useState(Math.min(5000, group.durationMs));
  const [fromRole, setFromRole] = useState<BanditRole>("music");
  const [toRole, setToRole] = useState<BanditRole>("sfx");
  const [audition, setAudition] = useState<{ role: AuditionRole; key: number } | null>(null);
  const [moved, setMoved] = useState<{ fromPath: string; toPath: string } | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [dismissed, setDismissed] = useState<{ version: string; starts: number[] } | null>(null);
  const [suggestion, setSuggestion] = useState<{ version: string; passage: BanditSuggestion; listened: boolean } | null>(null);
  const [showSuggestionSettings, setShowSuggestionSettings] = useState(false);
  const [showAllSuggestions, setShowAllSuggestions] = useState(false);
  const trackFor = (role: BanditRole) => tracks.find((track) =>
    track.id === `trk-clip-${group.groupId}-${role}` && track.bandit?.groupId === group.groupId);
  const from = intactClip(trackFor(fromRole), group.durationMs);
  const to = intactClip(trackFor(toRole), group.durationMs);
  const compatible = from && to && from.startMs === to.startMs;
  const music = intactClip(trackFor("music"), group.durationMs);
  const sfx = intactClip(trackFor("sfx"), group.durationMs);
  const musicHash = music?.sourceSha256;
  const sfxHash = sfx?.sourceSha256;
  const version = music && sfx && music.startMs === sfx.startMs
    ? JSON.stringify([projectId, mixId, group.groupId, musicHash, sfxHash])
    : null;
  const analysisVersion = analysis?.version;
  const passages = analysisVersion === version ? analysis?.passages : undefined;
  const visiblePassages = passages?.filter((passage) =>
    dismissed?.version !== version || !dismissed.starts.includes(passage.startMs));
  const reviewingSuggestion = !!suggestion && suggestion.version === version;
  const showManualSettings = !reviewingSuggestion || showSuggestionSettings;
  const shownPassages = reviewingSuggestion && !showAllSuggestions ? [suggestion.passage] : visiblePassages;
  const readyToMove = !suggestion || (suggestion.version === version && suggestion.listened);
  const offset = from ? Math.round(playheadMs) - from.startMs : -1;
  const valid = startMs >= 0 && endMs > startMs && endMs <= group.durationMs;

  useEffect(() => {
    if (!open || busy || !version || !musicHash || !sfxHash || analysisVersion === version) return;
    let active = true;
    api.suggestBanditPassages(projectId, {
      mixId, groupId: group.groupId, musicSha256: musicHash, sfxSha256: sfxHash,
    }).then(
      (passages) => { if (active) setAnalysis({ version, passages }); },
      () => { if (active) setAnalysis({ version, passages: null }); },
    );
    return () => { active = false; };
  }, [open, busy, version, musicHash, sfxHash, analysisVersion, projectId, mixId, group.groupId]);

  function pathFor(role: AuditionRole): string | undefined {
    if (role === "original") return sources?.banditOriginals?.[group.groupId];
    const track = trackFor(role);
    const path = sources?.stems.find((stem) => stem.trackId === track?.id)?.path;
    const clip = track?.clips[0];
    if (clip && path?.replace(/\\/g, "/").endsWith(`/${clip.sourcePath.replace(/\\/g, "/")}`)) return path;
  }

  function editRange(set: (ms: number) => void, value: number) {
    setAudition(null);
    setMoved(null);
    setSuggestion(null);
    set(value);
  }

  function auditionRole(role: AuditionRole) {
    setAudition((previous) => ({ role, key: (previous?.key ?? 0) + 1 }));
  }

  function chooseSuggestion(passage: BanditSuggestion) {
    if (!version) return;
    setSuggestion({ version, passage, listened: false });
    setShowSuggestionSettings(false);
    setShowAllSuggestions(false);
    setStartMs(passage.startMs);
    setEndMs(passage.endMs);
    setFromRole("music");
    setToRole("sfx");
    setMoved(null);
    auditionRole("music");
  }

  function clearSuggestion() {
    setSuggestion(null);
    setStartMs(Number.NaN);
    setEndMs(Number.NaN);
  }

  function dismissSuggestion() {
    if (!suggestion || suggestion.version !== version) return;
    const { version: dismissedVersion, passage } = suggestion;
    setDismissed((previous) => ({
      version: dismissedVersion,
      starts: [...(previous?.version === dismissedVersion ? previous.starts : []), passage.startMs],
    }));
    setAudition(null);
    clearSuggestion();
    suggestionTitle.current?.focus();
  }

  function transfer() {
    if (!from || !to || !compatible || !valid || busy || !readyToMove) return;
    setAudition(null);
    setMoved(null);
    void onReclassify({
      mixId, groupId: group.groupId, fromRole, toRole,
      fromSha256: from.sourceSha256, toSha256: to.sourceSha256, startMs, endMs,
    }).then(() => {
      if (suggestion) clearSuggestion();
      setMoved({ fromPath: from.sourcePath, toPath: to.sourcePath });
    }, () => {});
  }

  const audioPath = audition && (!suggestion || suggestion.version === version) && pathFor(audition.role);

  function close() {
    setOpen(false);
    setAudition(null);
  }

  return (
    <>
      <button type="button" className="btn bandit-review-trigger" ref={trigger} aria-haspopup="dialog"
        aria-expanded={open} aria-controls={open ? panelId : undefined}
        onClick={() => open ? close() : setOpen(true)}>{t("bandit.review")}</button>
      <AnchoredPopin open={open} onClose={close} anchorRef={trigger} panelId={panelId} labelId={titleId}
        className="bandit-review" preferAboveAnchor>
        <div className="anchored-popin-header">
          <h3 id={titleId}>{t("bandit.review")}</h3>
          <PopinCloseButton label={t("bandit.close")} onClick={close} />
        </div>
        <fieldset disabled={busy}>
          {version && (
            <section className="bandit-suggestions" aria-labelledby={`${panelId}-suggestions`}>
              <h4 id={`${panelId}-suggestions`} ref={suggestionTitle} tabIndex={-1}>{t("bandit.suggestions")}</h4>
              {passages === undefined && <p className="hint" role="status">{t("bandit.analyzing")}</p>}
              {passages === null && (
                <div className="bandit-controls">
                  <p className="hint" role="status">{t("bandit.analysisFailed")}</p>
                  <button type="button" className="btn" onClick={() => setAnalysis(null)}>{t("bandit.analyzeAgain")}</button>
                </div>
              )}
              {visiblePassages?.length === 0 && (
                <p className="hint" role="status">{t(passages?.length ? "bandit.suggestionsReviewed" : "bandit.noSuggestions")}</p>
              )}
              {!!visiblePassages?.length && (
                <>
                  {!reviewingSuggestion && <p className="hint">{t("bandit.suggestionsHint")}</p>}
                  <div className="bandit-controls" id={`${panelId}-passages`}>
                    {shownPassages?.map((passage) => (
                      <button type="button" className="btn" key={passage.startMs}
                        aria-pressed={suggestion?.version === version && suggestion.passage.startMs === passage.startMs}
                        onClick={() => chooseSuggestion(passage)}>
                        {formatMs(passage.startMs)} – {formatMs(passage.endMs)}
                      </button>
                    ))}
                    {reviewingSuggestion && visiblePassages.length > 1 && (
                      <button type="button" className="btn" aria-expanded={showAllSuggestions}
                        aria-controls={`${panelId}-passages`}
                        onClick={() => setShowAllSuggestions((shown) => !shown)}>
                        {t("bandit.otherSuggestions")}
                      </button>
                    )}
                  </div>
                </>
              )}
            </section>
          )}
          {showManualSettings && <div className="bandit-controls">
            <label>{t("bandit.start")}
              <input type="number" min="0" max={group.durationMs} step="1" value={Number.isNaN(startMs) ? "" : startMs}
                onChange={(event) => editRange(setStartMs, Math.round(event.target.valueAsNumber))} />
            </label>
            <label>{t("bandit.end")}
              <input type="number" min="1" max={group.durationMs} step="1" value={Number.isNaN(endMs) ? "" : endMs}
                onChange={(event) => editRange(setEndMs, Math.round(event.target.valueAsNumber))} />
            </label>
            <button type="button" className="btn" disabled={!compatible || offset < 0 || offset >= endMs}
              onClick={() => editRange(setStartMs, offset)}>{t("passage.usePlayhead")}</button>
            <button type="button" className="btn" disabled={!compatible || offset <= startMs || offset > group.durationMs}
              onClick={() => editRange(setEndMs, offset)}>{t("bandit.endAtPlayhead")}</button>
          </div>}
          <div className="bandit-controls" role="group" aria-label={t("bandit.listen")}>
            {auditionRoles.map((role) => (
              <button type="button" className="btn" key={role} aria-pressed={audition?.role === role}
                aria-label={t(`bandit.listen.${role}`)}
                disabled={!valid || !pathFor(role)}
                onClick={() => auditionRole(role)}>
                {t(`bandit.role.${role}`)}
              </button>
            ))}
          </div>
          {!busy && audition && audioPath && (
            <TakePreviewPlayer key={audition.key} audioPath={audioPath} label={t(`bandit.role.${audition.role}`)}
              start={startMs / 1000} end={endMs / 1000} autoPlay
              onRangePlayed={suggestion && audition.role === "music" ? () => {
                setSuggestion((current) => current === suggestion && !current.listened
                  ? { ...current, listened: true } : current);
              } : undefined} />
          )}
          {showManualSettings && <div className="bandit-controls">
            <label>{t("bandit.from")}
              <select value={fromRole} onChange={(event) => {
                const role = event.target.value as BanditRole;
                setFromRole(role);
                if (role === toRole) setToRole(fromRole);
                setMoved(null);
                setSuggestion(null);
              }}>
                {roles.map((role) => <option value={role} key={role}>{t(`bandit.role.${role}`)}</option>)}
              </select>
            </label>
            <label>{t("bandit.to")}
              <select value={toRole} onChange={(event) => {
                setToRole(event.target.value as BanditRole);
                setMoved(null);
                setSuggestion(null);
              }}>
                {roles.map((role) => <option disabled={role === fromRole} value={role} key={role}>{t(`bandit.role.${role}`)}</option>)}
              </select>
            </label>
          </div>}
          <div className="bandit-controls">
            <button type="button" className="btn primary" disabled={!valid || !compatible || !readyToMove} onClick={transfer}>
              {t(reviewingSuggestion ? "bandit.moveToSfx" : "bandit.move")}
            </button>
            {reviewingSuggestion && (
              <>
                <button type="button" className="btn" aria-label={t("bandit.dismissSuggestion")}
                  onClick={dismissSuggestion}>{t("bandit.dismissSuggestionShort")}</button>
                {!showSuggestionSettings && <button type="button" className="btn"
                  onClick={() => {
                    setShowSuggestionSettings(true);
                    suggestionTitle.current?.focus();
                  }}>{t("bandit.adjustSuggestion")}</button>}
              </>
            )}
          </div>
        </fieldset>
        {suggestion && !readyToMove && <p className="hint" role="status">
          {t(suggestion.version === version ? "bandit.listenBeforeMove" : "bandit.suggestionChanged")}
        </p>}
        {compatible && valid && <p className="hint">{t("bandit.moveHint")}</p>}
        {!compatible && <p className="hint">{t("bandit.changed")}</p>}
        {!valid && <p className="hint">{t("bandit.bounds")}</p>}
        {moved && from && to && from.sourcePath !== moved.fromPath && to.sourcePath !== moved.toPath && (
          <p className="hint" role="status">{t("bandit.moved")}</p>
        )}
      </AnchoredPopin>
    </>
  );
}
