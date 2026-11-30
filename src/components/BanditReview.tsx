import { useId, useRef, useState } from "react";
import type { BanditReclassification, BanditRole, BanditStem, MixClip, MixTrack, PlaybackSources } from "../lib/types";
import { t } from "../ui/i18n";
import { AnchoredPopin } from "./AnchoredPopin";
import { PopinCloseButton } from "./PopinCloseButton";
import { TakePreviewPlayer } from "./TakePreviewPlayer";

const roles: BanditRole[] = ["speech", "music", "sfx"];
const auditionRoles = ["original", ...roles] as const;
type AuditionRole = (typeof auditionRoles)[number];

function intactClip(track: MixTrack | undefined, durationMs: number): MixClip | undefined {
  if (!track || track.locked || track.clips.length !== 1) return;
  const [clip] = track.clips;
  if (clip.offsetMs !== 0 || clip.durationMs !== durationMs || clip.takeActive === false) return;
  if (clip.processingEnabled !== false && (clip.followProjectTempo || (clip.timeStretchRatio ?? 1) !== 1 || (clip.pitchSemitones ?? 0) !== 0)) return;
  return clip;
}

export function BanditReview({ group, mixId, tracks, sources, playheadMs, busy, onReclassify }: {
  group: BanditStem;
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
  const [open, setOpen] = useState(false);
  const [startMs, setStartMs] = useState(0);
  const [endMs, setEndMs] = useState(Math.min(5000, group.durationMs));
  const [fromRole, setFromRole] = useState<BanditRole>("music");
  const [toRole, setToRole] = useState<BanditRole>("sfx");
  const [audition, setAudition] = useState<{ role: AuditionRole; key: number } | null>(null);
  const [moved, setMoved] = useState<{ fromPath: string; toPath: string } | null>(null);
  const trackFor = (role: BanditRole) => tracks.find((track) =>
    track.id === `trk-clip-${group.groupId}-${role}` && track.bandit?.groupId === group.groupId);
  const from = intactClip(trackFor(fromRole), group.durationMs);
  const to = intactClip(trackFor(toRole), group.durationMs);
  const compatible = from && to && from.startMs === to.startMs;
  const offset = from ? Math.round(playheadMs) - from.startMs : -1;
  const valid = startMs >= 0 && endMs > startMs && endMs <= group.durationMs;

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
    set(value);
  }

  function transfer() {
    if (!from || !to || !compatible || !valid || busy) return;
    setAudition(null);
    setMoved(null);
    void onReclassify({
      mixId, groupId: group.groupId, fromRole, toRole,
      fromSha256: from.sourceSha256, toSha256: to.sourceSha256, startMs, endMs,
    }).then(() => setMoved({ fromPath: from.sourcePath, toPath: to.sourcePath }), () => {});
  }

  const audioPath = audition && pathFor(audition.role);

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
          <div className="bandit-controls">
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
          </div>
          <div className="bandit-controls" role="group" aria-label={t("bandit.listen")}>
            {auditionRoles.map((role) => (
              <button type="button" className="btn" key={role} aria-pressed={audition?.role === role}
                disabled={!valid || !pathFor(role)}
                onClick={() => setAudition((previous) => ({ role, key: (previous?.key ?? 0) + 1 }))}>
                {t(`bandit.listen.${role}`)}
              </button>
            ))}
          </div>
          {!busy && audition && audioPath && (
            <TakePreviewPlayer key={audition.key} audioPath={audioPath} label={t(`bandit.role.${audition.role}`)}
              start={startMs / 1000} end={endMs / 1000} autoPlay />
          )}
          <div className="bandit-controls">
            <label>{t("bandit.from")}
              <select value={fromRole} onChange={(event) => {
                const role = event.target.value as BanditRole;
                setFromRole(role);
                if (role === toRole) setToRole(fromRole);
                setMoved(null);
              }}>
                {roles.map((role) => <option value={role} key={role}>{t(`bandit.role.${role}`)}</option>)}
              </select>
            </label>
            <label>{t("bandit.to")}
              <select value={toRole} onChange={(event) => { setToRole(event.target.value as BanditRole); setMoved(null); }}>
                {roles.map((role) => <option disabled={role === fromRole} value={role} key={role}>{t(`bandit.role.${role}`)}</option>)}
              </select>
            </label>
            <button type="button" className="btn primary" disabled={!valid || !compatible} onClick={transfer}>
              {t("bandit.move")}
            </button>
          </div>
        </fieldset>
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
