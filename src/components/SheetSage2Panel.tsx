import { useEffect, useId, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  REINTERPRETATION_DISCLAIMER_FR,
  assertAbcConfirmedForYue2,
  checkSheetsageReadiness,
  createSheetsageTranscriber,
  defaultSheetsageProbe,
  type LiveSheetsageRunner,
  type SheetsageProgress,
  type SheetsageRuntimeProbe,
  type SheetsageTranscribeResult,
} from "@song-maker/sheetsage";
import type { FormInput, InstallProgress, PlaybackSources } from "../lib/types";
import { api } from "../lib/api";
import { isTauriRuntime, runtimeApi } from "../lib/runtimeHost";
import { scoreRepriseSources } from "../lib/scoreRepriseSources";
import { profileLocale, t } from "../ui/i18n";
import { AbcStaffView } from "./AbcStaffView";

export type SheetSage2PanelProps = {
  projectId: string;
  form: FormInput;
  playbackSources: PlaybackSources | null;
  busy: boolean;
  hideTitle?: boolean;
  generationBlockedReason?: string | null;
  onConfirmGenerate: (confirmedAbc: string, cot: "melody" | "full") => void | Promise<void>;
  playbackSeconds?: number;
  playbackReady?: boolean;
  onSeekPlayback?: (seconds: number) => void;
  /**
   * Open transcribed ABC as an editable ScoreDocument draft in the piano roll.
   * Source audio is never mutated. Optional — when omitted, MIDI draft button is hidden.
   */
  onOpenScoreDraft?: (abc: string, meta: { mode: "melody" | "full" }) => void | Promise<void>;
};

type SheetsageInstallInfo = {
  bytes: number;
};

/**
 * Audio → SheetSage2 ABC → edit → confirm → YuE2.
 * Opt-in weight install + Tauri LiveSheetsageRunner when binary+weights present.
 */
export function SheetSage2Panel({
  projectId,
  form,
  playbackSources,
  busy,
  hideTitle = false,
  generationBlockedReason,
  onConfirmGenerate,
  playbackSeconds = 0,
  playbackReady = false,
  onSeekPlayback,
  onOpenScoreDraft,
}: SheetSage2PanelProps) {
  const [licenseAccepted, setLicenseAccepted] = useState(false);
  const [sourceChoice, setSourceChoice] = useState("mixdown");
  const sourceHintId = useId();
  const generationReasonId = useId();
  const [mode, setMode] = useState<"melody" | "full">("melody");
  const [nVoices, setNVoices] = useState(2);
  const [progress, setProgress] = useState<SheetsageProgress | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeDetails, setNoticeDetails] = useState<string | null>(null);
  const [proposedAbc, setProposedAbc] = useState<string>("");
  const [confirmed, setConfirmed] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installProgress, setInstallProgress] = useState<InstallProgress | null>(
    null,
  );
  const [installInfo, setInstallInfo] = useState<SheetsageInstallInfo | null>(
    null,
  );
  const [hostProbe, setHostProbe] = useState<Partial<SheetsageRuntimeProbe> | null>(
    null,
  );
  const abortRef = useRef<AbortController | null>(null);
  const jobIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!import.meta.env.VITE_CAPTURE) return;
    window.__captureForceSheetsageReady = () => {
      setProposedAbc("X:1\nT:Capture\nM:4/4\nL:1/8\nK:C\nCDEF GABc|");
      setConfirmed(true);
      setLicenseAccepted(true);
    };
    return () => {
      delete window.__captureForceSheetsageReady;
    };
  }, []);

  const refreshProbe = async () => {
    if (!isTauriRuntime()) return;
    const p = await runtimeApi.sheetsageProbe();
    setHostProbe({
      binaryPresent: p.binaryPresent,
      binaryPath: p.binaryPath,
      weightsPresent: p.weightsPresent,
      weightsPath: p.weightsPath,
      weightsSha256Verified: p.weightsSha256Verified,
      diskBytesAvailable: p.diskBytesAvailable,
      acceleration:
        p.acceleration === "cuda" || p.acceleration === "cpu"
          ? p.acceleration
          : "unknown",
    });
  };

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    void (async () => {
      try {
        const [info] = await Promise.all([
          runtimeApi.sheetsageInstallInfo(),
          refreshProbe(),
        ]);
        if (!cancelled) setInstallInfo(info);
      } catch (e) {
        if (!cancelled) {
          setNotice(t("sheetsage.error.check"));
          setNoticeDetails(e instanceof Error ? e.message : String(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    void listen<InstallProgress>("sheetsage2-progress", (event) => {
      setInstallProgress(event.payload);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  const probe = useMemo(
    () =>
      defaultSheetsageProbe({
        ...hostProbe,
        licenseAccepted,
      }),
    [hostProbe, licenseAccepted],
  );
  const readiness = useMemo(
    () => checkSheetsageReadiness(probe),
    [probe],
  );

  const liveRunner: LiveSheetsageRunner | undefined = useMemo(() => {
    if (!isTauriRuntime()) return undefined;
    return async (request): Promise<SheetsageTranscribeResult> => {
      const jobId = `sheetsage-${Date.now()}`;
      jobIdRef.current = jobId;
      let audioPath = request.source.path?.trim() || "";
      if (!audioPath && request.source.kind === "mixdown") {
        request.onProgress?.({
          jobId,
          phase: "queued",
          fraction: 0.05,
          messageFr: t("sheetsage.progress.queued"),
        });
        try {
          audioPath = await api.exportAudio(projectId, "wav");
        } catch {
          return {
            status: "failed",
            jobId,
            abc: null,
            warnings: ["mixdown_export_failed"],
            messageFr: t("sheetsage.error.audioPreparation"),
            reinterpretationDisclaimerFr: REINTERPRETATION_DISCLAIMER_FR,
          };
        }
      }
      if (!audioPath) {
        return {
          status: "failed",
          jobId,
          abc: null,
          warnings: ["missing_audio_path"],
          messageFr: t("sheetsage.error.audioMissing"),
          reinterpretationDisclaimerFr: REINTERPRETATION_DISCLAIMER_FR,
        };
      }
      request.onProgress?.({
        jobId,
        phase: "transcribing",
        fraction: 0.2,
        messageFr: t("sheetsage.progress.transcribing"),
      });
      const outcome = await runtimeApi.sheetsageTranscribe({
        jobId,
        audioPath,
        mode: request.mode ?? "melody",
        nVoices: request.nVoices ?? null,
        licenseAccepted: request.licenseAccepted,
      });
      if (request.signal?.aborted || outcome.status === "cancelled") {
        return {
          status: "cancelled",
          jobId,
          abc: null,
          warnings: [],
          messageFr: t("sheetsage.progress.cancelled"),
          reinterpretationDisclaimerFr: REINTERPRETATION_DISCLAIMER_FR,
        };
      }
      return {
        status: outcome.status as SheetsageTranscribeResult["status"],
        jobId: outcome.jobId,
        abc: outcome.abc,
        warnings: outcome.warnings,
        messageFr: outcome.messageFr,
        reinterpretationDisclaimerFr: REINTERPRETATION_DISCLAIMER_FR,
      };
    };
  }, [projectId]);

  const sources = scoreRepriseSources(playbackSources);
  const selectedSource = sources.find((source) => source.id === sourceChoice);
  const sourceHint = sources.length === 0
    ? t("sheetsage.source.empty")
    : !selectedSource ? t("sheetsage.source.choose") : null;
  const canTranscribe = Boolean(selectedSource) && readiness.canAttemptTranscribe && !installing;

  const onInstallWeights = async () => {
    if (!isTauriRuntime()) {
      setNotice(t("sheetsage.install.needDesktop"));
      setNoticeDetails(null);
      return;
    }
    if (!licenseAccepted) {
      setNotice(t("sheetsage.install.needLicense"));
      setNoticeDetails(null);
      return;
    }
    setInstalling(true);
    setNotice(null);
    setNoticeDetails(null);
    setInstallProgress(null);
    try {
      await runtimeApi.installSheetsage2();
      setNotice(t("sheetsage.install.done"));
      const info = await runtimeApi.sheetsageInstallInfo();
      setInstallInfo(info);
      await refreshProbe();
    } catch (e) {
      setNotice(t("sheetsage.error.install"));
      setNoticeDetails(e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const onCancelInstall = async () => {
    if (!isTauriRuntime()) return;
    try {
      await runtimeApi.cancelSheetsage2Install();
      setNotice(t("sheetsage.install.cancelRequested"));
      setNoticeDetails(null);
    } catch (e) {
      setNotice(t("sheetsage.error.cancel"));
      setNoticeDetails(e instanceof Error ? e.message : String(e));
    }
  };

  const onTranscribe = async () => {
    if (!selectedSource || !canTranscribe || busy || transcribing) return;
    setTranscribing(true);
    setNotice(null);
    setNoticeDetails(null);
    setProposedAbc("");
    setConfirmed(false);
    setProgress(null);
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const transcriber = createSheetsageTranscriber(probe, liveRunner);
      const result = await transcriber.transcribe({
        source: selectedSource,
        licenseAccepted,
        mode,
        nVoices,
        signal: ac.signal,
        onProgress: setProgress,
      });
      const resultMessageKey = {
        ok: "sheetsage.result.ok",
        not_implemented: "sheetsage.result.unavailable",
        cancelled: "sheetsage.result.cancelled",
        failed: "sheetsage.result.failed",
        license_not_accepted: "sheetsage.result.license",
        missing_runtime: "sheetsage.result.runtime",
      } satisfies Record<SheetsageTranscribeResult["status"], string>;
      const problem = result.status === "failed"
        ? result.warnings.find((warning) =>
          warning === "mixdown_export_failed" || warning === "missing_audio_path" || warning === "invalid_audio")
        : undefined;
      setNotice(problem === "mixdown_export_failed"
        ? t("sheetsage.error.audioPreparation")
        : problem ? t("sheetsage.error.audioMissing") : t(resultMessageKey[result.status] as Parameters<typeof t>[0]));
      setNoticeDetails(
        result.status === "ok" || result.status === "cancelled" || (problem && problem !== "invalid_audio")
          ? null
          : result.messageFr,
      );
      if (result.status === "ok" && result.abc) {
        setProposedAbc(result.abc);
      }
    } catch (e) {
      setNotice(t("sheetsage.error.transcribe"));
      setNoticeDetails(e instanceof Error ? e.message : String(e));
    } finally {
      setTranscribing(false);
    }
  };

  const onCancel = async () => {
    abortRef.current?.abort();
    if (jobIdRef.current && isTauriRuntime()) {
      try {
        await runtimeApi.sheetsageCancel(jobIdRef.current);
        setNotice(t("sheetsage.result.cancelled"));
        setNoticeDetails(null);
      } catch (e) {
        setNotice(t("sheetsage.error.cancel"));
        setNoticeDetails(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const onConfirmScore = () => {
    const gate = assertAbcConfirmedForYue2(proposedAbc);
    if (!gate.ok) {
      setNotice(t("sheetsage.score.invalid"));
      setNoticeDetails(gate.messageFr);
      setConfirmed(false);
      return;
    }
    setConfirmed(true);
    setNotice(null);
    setNoticeDetails(null);
  };

  const onGenerate = () => {
    if (generationBlockedReason) return;
    const gate = assertAbcConfirmedForYue2(proposedAbc);
    if (!gate.ok || !confirmed) {
      setNotice(confirmed ? t("sheetsage.score.invalid") : t("sheetsage.needConfirm"));
      setNoticeDetails(confirmed ? gate.messageFr : null);
      return;
    }
    void onConfirmGenerate(proposedAbc.trim(), mode);
  };

  const onOpenDraft = () => {
    if (!onOpenScoreDraft || !proposedAbc.trim()) return;
    void onOpenScoreDraft(proposedAbc.trim(), { mode });
  };

  const showInstall =
    isTauriRuntime() &&
    licenseAccepted &&
    readiness.status === "missing_weights";
  const locale = profileLocale();
  const bytesLabel = installInfo
    ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(installInfo.bytes / 1e9)} ${locale === "en" ? "GB" : "Go"}`
    : locale === "en" ? "2.7 GB" : "2,7 Go";

  return (
    <section
      className="sheetsage-panel"
      aria-labelledby={hideTitle ? undefined : "sheetsage-title"}
      aria-label={hideTitle ? t("sheetsage.title") : undefined}
    >
      {!hideTitle && <h3 id="sheetsage-title">{t("sheetsage.title")}</h3>}
      <p className="hint">{t("sheetsage.intro")}</p>
      <p className="hint warn" role="note">
        {t("sheetsage.reinterpretation")}{" "}
        {t("sheetsage.licenseLimits")}{" "}
      </p>
      {licenseAccepted && readiness.status === "insufficient_disk" && (
        <p className="hint warn" role="status">{t("sheetsage.readiness.insufficientDisk")}</p>
      )}
      {licenseAccepted && readiness.status === "missing_binary" && (
        <p className="hint warn" role="status">{t("sheetsage.readiness.missingBinary")}</p>
      )}
      {licenseAccepted && readiness.status === "not_implemented" && (
        <p className="hint warn" role="status">{t("sheetsage.readiness.unavailable")}</p>
      )}

      <label className="phase3-check">
        <input
          type="checkbox"
          checked={licenseAccepted}
          onChange={(e) => {
            setLicenseAccepted(e.target.checked);
            setConfirmed(false);
          }}
        />
        {t("sheetsage.license")}
      </label>

      {showInstall && (
        <div className="phase3-bs-install">
          <p className="hint">{t("sheetsage.install.hint", { size: bytesLabel })}</p>
          <div className="btn-row">
            <button
              type="button"
              className="btn"
              disabled={busy || installing || !licenseAccepted}
              onClick={() => void onInstallWeights()}
            >
              {installing
                ? t("sheetsage.install.installing")
                : t("sheetsage.install")}
            </button>
            {installing && (
              <button
                type="button"
                className="btn ghost"
                onClick={() => void onCancelInstall()}
              >
                {t("sheetsage.install.cancel")}
              </button>
            )}
          </div>
          {installProgress && (
            <p className="hint">
              {installProgress.totalBytes
                ? t("sheetsage.install.progress", {
                    percent: Math.min(
                      100,
                      Math.round(
                        (installProgress.receivedBytes /
                          installProgress.totalBytes) *
                          100,
                      ),
                    ),
                  })
                : t("sheetsage.install.installing")}
            </p>
          )}
        </div>
      )}

      <label className="invariant-level">
        {t("sheetsage.source")}
        <select
          value={selectedSource?.id ?? ""}
          disabled={sources.length === 0 || transcribing}
          aria-describedby={sourceHint ? sourceHintId : undefined}
          onChange={(e) => {
            setSourceChoice(e.target.value);
            setConfirmed(false);
          }}
        >
          {!selectedSource && <option value="" disabled>{t("sheetsage.source.choose")}</option>}
          {sources.map((source) => (
            <option key={source.id} value={source.id}>{source.label}</option>
          ))}
        </select>
      </label>
      {sourceHint && <p className="hint" id={sourceHintId} role="status">{sourceHint}</p>}

      <label className="invariant-level">
        {t("sheetsage.mode")}
        <select
          value={mode}
          onChange={(e) => {
            setMode(e.target.value as "melody" | "full");
            setConfirmed(false);
          }}
        >
          <option value="melody">{t("sheetsage.mode.melody")}</option>
          <option value="full">{t("sheetsage.mode.full")}</option>
        </select>
      </label>

      <label className="invariant-level">
        {t("sheetsage.nVoices")}
        <select
          value={String(nVoices)}
          onChange={(e) => {
            setNVoices(Number(e.target.value));
            setConfirmed(false);
          }}
        >
          {[2, 3, 4, 5, 6, 7, 8].map((n) => (
            <option key={n} value={n}>
              {t("sheetsage.nVoices.option").replace("{n}", String(n))}
            </option>
          ))}
        </select>
      </label>
      <p className="hint">{t("sheetsage.nVoices.hint")}</p>
      <div className="btn-row">
        <button
          type="button"
          className="btn"
          disabled={busy || transcribing || !canTranscribe}
          aria-describedby={sourceHint ? sourceHintId : undefined}
          onClick={() => void onTranscribe()}
        >
          {transcribing ? t("sheetsage.transcribing") : t("sheetsage.transcribe")}
        </button>
        <button
          type="button"
          className="btn ghost"
          disabled={!transcribing}
          onClick={() => void onCancel()}
        >
          {t("sheetsage.cancel")}
        </button>
      </div>
      {progress && (
        <p className="hint">
          {t(`sheetsage.progress.${progress.phase}` as Parameters<typeof t>[0])}
          {progress.fraction != null
            ? ` (${Math.round(progress.fraction * 100)} %)`
            : ""}
        </p>
      )}

      <label className="invariant-level">
        {t("sheetsage.abc")}
        <textarea
          rows={8}
          className="sheetsage-abc"
          value={proposedAbc}
          placeholder={t("sheetsage.abcPlaceholder")}
          onChange={(e) => {
            setProposedAbc(e.target.value);
            setConfirmed(false);
          }}
          spellCheck={false}
        />
      </label>
      <p className="hint">{t("sheetsage.pasteHint")}</p>

      {/^X:/m.test(proposedAbc.trim()) && (
        <details className="sheetsage-staff" open>
          <summary>{t("sheetsage.staffPreview")}</summary>
          <AbcStaffView
            abc={proposedAbc}
            compact
            playbackSeconds={playbackSeconds}
            playbackReady={playbackReady}
            onSeek={onSeekPlayback}
          />
        </details>
      )}

      <div className="btn-row">
        {onOpenScoreDraft && (
          <button
            type="button"
            className="btn"
            disabled={busy || !proposedAbc.trim()}
            onClick={onOpenDraft}
          >
            {t("sheetsage.openScoreDraft")}
          </button>
        )}
        <button
          type="button"
          className="btn"
          disabled={busy || !proposedAbc.trim()}
          onClick={onConfirmScore}
        >
          {t("sheetsage.confirmScore")}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={busy || !confirmed || !proposedAbc.trim() || Boolean(generationBlockedReason)}
          aria-describedby={generationBlockedReason ? generationReasonId : undefined}
          onClick={onGenerate}
        >
          {t("sheetsage.generateYue2")}
        </button>
      </div>
      {generationBlockedReason
        ? <p className="hint" id={generationReasonId} role="status">{generationBlockedReason}</p>
        : !confirmed && <p className="hint">{t("sheetsage.needConfirm")}</p>}
      <p className="hint">{t("sheetsage.scoreDraftHint")}</p>
      {confirmed && !generationBlockedReason && (
        <p className="hint ok">{t("sheetsage.confirmed", { style: form.style || "—" })}</p>
      )}
      {notice && (
        <div className="phase3-download-notice" role="status" aria-live="polite">
          <p>{notice}</p>
          {noticeDetails && (
            <details>
              <summary>{t("sheetsage.detailsForSupport")}</summary>
              <pre>{noticeDetails}</pre>
            </details>
          )}
        </div>
      )}
    </section>
  );
}

declare global {
  interface Window {
    __captureForceSheetsageReady?: () => void;
  }
}
