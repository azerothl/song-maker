import type { ProfilesState } from "./profilesTypes";
import type {
  AccelerationKind,
  HealthSnapshot,
  InstallErrorCause,
  InstallErrorInfo,
  InstallFilePlan,
  InstallPlan,
  InstallProgress,
  SetupGpuInfo,
} from "./types";
import {
  DEMUCS_327_ISSUE_URL,
  HTDEMUCS_MAINTAINER_QUOTE_EN,
  HTDEMUCS_NOTICE_FR,
} from "@song-maker/stem-providers";
import { profileLocale, t } from "../ui/i18n";

export const MIX_ONLY_STORAGE_KEY = "song-maker.first-launch.mix-only";
export const NVIDIA_DRIVERS_URL = "https://www.nvidia.com/Download/index.aspx";
export const YUE2_LICENSE_URL = "https://creativecommons.org/licenses/by-nc/4.0/";

/** @deprecated Utiliser `DEMUCS_327_ISSUE_URL` — conservé pour imports existants. */
export const HTDEMUCS_LICENSE_URL = DEMUCS_327_ISSUE_URL;

export const HTDEMUCS_SCIENTIFIC_QUOTE_EN = HTDEMUCS_MAINTAINER_QUOTE_EN;

export const HTDEMUCS_LICENSE_REQUIRED_FR =
  "Cochez « J’ai lu la licence » pour HTDemucs avant le téléchargement.";

/** Même texte que `HTDEMUCS_NOTICE_FR` (stem-providers). */
export const HTDEMUCS_FIRST_LAUNCH_NOTICE_FR = HTDEMUCS_NOTICE_FR;

/** Pics publiés YuE2 (spec §2.2), pas une mesure live. */
export const YUE2_Q4_PEAK_MIB = 7755;
export const YUE2_Q8_PEAK_MIB = 8867;

export const LICENSE_REQUIRED_FR = "Acceptez la licence pour continuer.";
export const Q8_VRAM_FAILURE_RISK_FR = "Risque d'échec sur cette carte";

/** Seuil VRAM Q8 (pins / health.rs) — utilisé pour le libellé i18n de recommandation. */
export const VRAM_Q8_THRESHOLD_MIB = 12_288;

export type ModelPack = "q4" | "q8";
export type FirstLaunchView = "loading" | "gpu" | "noGpu" | "download" | "interrupted";

export type FileRowStatus = "complete" | "partial" | "missing" | "active" | "waiting" | "error";

export type FileRow = {
  name: string;
  title: string;
  hint: string;
  status: FileRowStatus;
  receivedBytes: number;
  totalBytes: number | null;
  percent: number;
  bytesPerSec: number | null;
};

export type DownloadBuckets = {
  engineBytes: number;
  modelBytes: number;
  totalBytes: number;
};

export type InstallErrorCopy = {
  title: string;
  body: string;
  steps: string[];
};

export function isMixOnlySkipped(): boolean {
  try {
    return globalThis.localStorage?.getItem(MIX_ONLY_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function persistMixOnlySkip(): void {
  try {
    globalThis.localStorage?.setItem(MIX_ONLY_STORAGE_KEY, "1");
  } catch {
    /* ignore quota / private mode */
  }
}

export function clearMixOnlySkip(): void {
  try {
    globalThis.localStorage?.removeItem(MIX_ONLY_STORAGE_KEY);
  } catch {
    /* ignore quota / private mode */
  }
}

export function profileHome(state: ProfilesState | null): "projects" | "library" {
  const active = state?.profiles.find((profile) => profile.id === state.activeProfileId);
  return active?.projectCount === 0 ? "projects" : "library";
}

export function setupComplete(health: HealthSnapshot | null): boolean {
  return Boolean(health?.modelsOk && health?.binaryOk);
}

export function parsePack(value: string | undefined | null): ModelPack {
  return value === "q8" ? "q8" : "q4";
}

/** Le pack affiché dans Réglages n’est utilisable qu’après téléchargement. */
export function yue2PackNeedsInstall(input: {
  selected: ModelPack;
  activePack: string | null | undefined;
  modelsOk: boolean;
  localYue2Enabled: boolean;
}): boolean {
  if (!input.localYue2Enabled || !input.modelsOk) return true;
  return parsePack(input.activePack) !== input.selected;
}

function numberLocale(): string {
  return profileLocale() === "en" ? "en-US" : "fr-FR";
}

export function formatBytesFr(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  const loc = numberLocale();
  if (value >= 1024 ** 3) {
    const go = value / 1024 ** 3;
    const digits = go >= 10 ? 0 : 1;
    return `${go.toLocaleString(loc, { maximumFractionDigits: digits, minimumFractionDigits: digits })} ${t("firstLaunch.unit.gb")}`;
  }
  if (value >= 1024 ** 2) {
    return `${Math.round(value / 1024 ** 2).toLocaleString(loc)} ${t("firstLaunch.unit.mb")}`;
  }
  if (value >= 1024) {
    return `${Math.round(value / 1024).toLocaleString(loc)} ${t("firstLaunch.unit.kb")}`;
  }
  return `${Math.round(value)} ${t("firstLaunch.unit.b")}`;
}

export function formatVramGo(vramMib: number | null | undefined): string | null {
  if (vramMib == null || vramMib <= 0) return null;
  const go = vramMib / 1024;
  const digits = Number.isInteger(go) ? 0 : 1;
  return `${go.toLocaleString(numberLocale(), { maximumFractionDigits: digits })} ${t("firstLaunch.unit.gb")}`;
}

export function formatRateFr(bytesPerSec: number | null | undefined): string | null {
  if (bytesPerSec == null || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return null;
  return `${formatBytesFr(bytesPerSec)}/s`;
}

export function formatEtaFr(seconds: number | null | undefined, isEstimate: boolean): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) {
    return isEstimate ? t("firstLaunch.eta.pendingEstimate") : t("firstLaunch.eta.unknown");
  }
  const rounded = Math.max(0, Math.round(seconds));
  const min = Math.floor(rounded / 60);
  const sec = rounded % 60;
  let core: string;
  if (min >= 60) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    core = t("firstLaunch.eta.hoursMinutes", { h, m });
  } else if (min > 0) {
    core =
      sec > 0
        ? t("firstLaunch.eta.minutesSeconds", { min, sec })
        : t("firstLaunch.eta.minutesOnly", { min });
  } else {
    core = t("firstLaunch.eta.secondsOnly", { sec });
  }
  return isEstimate ? `${core}${t("firstLaunch.eta.suffixEstimate")}` : core;
}

export function relativeLuminance(hex: string): number {
  const raw = hex.replace("#", "").trim();
  const n = raw.length === 3
    ? raw.split("").map((c) => c + c).join("")
    : raw;
  const r = Number.parseInt(n.slice(0, 2), 16) / 255;
  const g = Number.parseInt(n.slice(2, 4), 16) / 255;
  const b = Number.parseInt(n.slice(4, 6), 16) / 255;
  const lin = (c: number) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

export const FIRST_LAUNCH_TOKENS = {
  text: "#F3F0FA",
  card: "#221E2C",
  muted: "#BDB6CF",
  teal: "#5ED8C9",
  license: "#E4DEF3",
  button: "#805CDF",
  buttonHover: "#6A3FD9",
  buttonText: "#FFFFFF",
  alert: "#FFD5CF",
  alertBg: "#3A1F26",
  focus: "#FFD76A",
  link: "#C4B2FF",
  line2: "#7A6EA1",
  panel: "#2A2536",
  foot: "#1F1B28",
} as const;

export function fileMeta(name: string): { title: string; hint: string; kind: "engine" | "model" | "vae" | "stems" | "sidecar" } {
  const lower = name.toLowerCase();
  if (lower.includes("yue2-3b-q8")) {
    return { title: "YuE2 (Q8)", hint: t("firstLaunch.file.model.hint"), kind: "model" };
  }
  if (lower.includes("yue2-3b-q4")) {
    return { title: "YuE2 (Q4)", hint: t("firstLaunch.file.model.hint"), kind: "model" };
  }
  if (lower.includes("yue2-vae")) {
    return {
      title: t("firstLaunch.file.vae.title"),
      hint: t("firstLaunch.file.vae.hint"),
      kind: "vae",
    };
  }
  if (lower.includes("htdemucs")) {
    return {
      title: t("firstLaunch.file.stems.title"),
      hint: t("firstLaunch.file.stems.hint"),
      kind: "stems",
    };
  }
  if (lower.includes("cudart")) {
    return {
      title: t("firstLaunch.file.cuda.title"),
      hint: t("firstLaunch.file.cuda.hint"),
      kind: "engine",
    };
  }
  if (lower.endsWith(".json") || lower.endsWith(".tiktoken")) {
    return { title: name, hint: t("firstLaunch.file.sidecar.hint"), kind: "sidecar" };
  }
  return {
    title: t("firstLaunch.file.engine.title"),
    hint: t("firstLaunch.file.engine.hint"),
    kind: "engine",
  };
}

export function bucketPlanBytes(plan: InstallPlan | null): DownloadBuckets {
  if (!plan) {
    return { engineBytes: 0, modelBytes: 0, totalBytes: 0 };
  }
  let engineBytes = 0;
  let modelBytes = 0;
  for (const file of plan.files) {
    const remaining = file.remainingBytes;
    if (fileMeta(file.name).kind === "model") modelBytes += remaining;
    else engineBytes += remaining;
  }
  return {
    engineBytes,
    modelBytes,
    totalBytes: plan.bytesToDownload,
  };
}

/** Tailles épinglées YuE2 (spec §2.2), pas les exemples de maquette. */
export const YUE2_Q4_BYTES = 2_665_632_320;
export const YUE2_Q8_BYTES = 4_264_186_432;

export function packModelBytes(pack: ModelPack): number {
  return pack === "q8" ? YUE2_Q8_BYTES : YUE2_Q4_BYTES;
}

export function yue2PeakMib(pack: ModelPack): number {
  return pack === "q8" ? YUE2_Q8_PEAK_MIB : YUE2_Q4_PEAK_MIB;
}

export function vramBarPercent(pack: ModelPack, vramMib: number | null | undefined): number {
  if (vramMib == null || vramMib <= 0) return pack === "q8" ? 90 : 70;
  return Math.min(100, Math.round((yue2PeakMib(pack) / vramMib) * 100));
}

export function licenseAllowsDownload(
  accepted: boolean,
  settingsLicenseAccepted?: boolean,
): boolean {
  return accepted || Boolean(settingsLicenseAccepted);
}

export function htdemucsLicenseAllowsDownload(
  accepted: boolean,
  settingsLicenseAccepted?: boolean,
): boolean {
  return accepted || Boolean(settingsLicenseAccepted);
}

/** Q8 reste choisissable même si le pic YuE2 dépasse la VRAM détectée. */
export function modelPackVramFailureRisk(
  pack: ModelPack,
  vramMib: number | null | undefined,
): boolean {
  if (pack !== "q8") return false;
  if (vramMib == null || vramMib <= 0) return true;
  return yue2PeakMib("q8") > vramMib;
}

export function fileStatusShowsWarningIcon(status: FileRowStatus): boolean {
  return status === "error";
}

/**
 * Libellés file vs bloqué : « En attente » seul est ambigu (#202).
 * - waiting + fichier actif → file d’attente séquentielle
 * - waiting pendant downloading/preparing sans titre actif → file (ex. preparing)
 * - waiting sans actif (ex. après erreur) / missing → à télécharger (pas bloqué)
 */
export function queuedFileStatusFr(input: {
  status: "waiting" | "missing";
  activeTitle?: string | null;
  licenseBlocked?: boolean;
  /** True while install progress is `downloading` or `preparing`. */
  installInFlight?: boolean;
}): { primary: string; secondary?: string } {
  if (input.licenseBlocked) {
    return { primary: t("firstLaunch.status.licenseBlocked") };
  }
  if (input.status === "waiting" && input.activeTitle) {
    return {
      primary: t("firstLaunch.status.queued"),
      secondary: t("firstLaunch.status.startsAfter", { title: input.activeTitle }),
    };
  }
  if (input.status === "waiting" && input.installInFlight) {
    return { primary: t("firstLaunch.status.queued") };
  }
  return { primary: t("firstLaunch.status.toDownload") };
}

/** Rang du fichier actif dans la liste (1-based), dérivé des lignes affichées (#202). */
export function downloadProgressOrdinal(
  progress: InstallProgress | null,
  rows: FileRow[],
): { index: number; total: number } | null {
  if (rows.length === 0) {
    if (progress?.fileCount === 0) {
      return { index: 0, total: 0 };
    }
    return null;
  }
  const activeIdx = rows.findIndex((row) => row.status === "active");
  if (activeIdx >= 0) {
    return { index: activeIdx + 1, total: rows.length };
  }
  if (
    progress &&
    (progress.state === "downloading" || progress.state === "preparing") &&
    progress.fileCount > 0
  ) {
    const index = Math.min(Math.max(1, progress.fileIndex), progress.fileCount);
    return { index, total: Math.max(rows.length, progress.fileCount) };
  }
  return null;
}

export type DownloadAnnounceSnapshot = {
  lead: string | null;
  activeTitle: string | null;
  errorCount: number;
  completeCount: number;
};

export function downloadAnnounceSnapshot(
  rows: FileRow[],
  lead: string | null,
): DownloadAnnounceSnapshot {
  return {
    lead,
    activeTitle: rows.find((row) => row.status === "active")?.title ?? null,
    errorCount: rows.filter((row) => row.status === "error").length,
    completeCount: rows.filter((row) => row.status === "complete").length,
  };
}

export function downloadLiveAnnouncementChanged(
  prev: DownloadAnnounceSnapshot | null,
  next: DownloadAnnounceSnapshot,
): boolean {
  if (!prev) return Boolean(next.lead || next.activeTitle || next.errorCount || next.completeCount);
  return (
    prev.lead !== next.lead ||
    prev.activeTitle !== next.activeTitle ||
    prev.errorCount !== next.errorCount ||
    prev.completeCount !== next.completeCount
  );
}

export function licensesBlockDownload(
  accepted: boolean,
  settingsYue2?: boolean,
  htdemucsAccepted?: boolean,
  settingsHtdemucs?: boolean,
): boolean {
  return (
    !licenseAllowsDownload(accepted, settingsYue2) ||
    !htdemucsLicenseAllowsDownload(
      htdemucsAccepted ?? false,
      settingsHtdemucs,
    )
  );
}

/** Blocage par licence sur une ligne en attente (HTDemucs vs reste du plan). */
export function fileRowLicenseBlocked(input: {
  fileName: string;
  status: FileRowStatus;
  yue2Accepted: boolean;
  settingsYue2?: boolean;
  htdemucsAccepted: boolean;
  settingsHtdemucs?: boolean;
}): boolean {
  if (input.status !== "waiting" && input.status !== "missing") return false;
  const lower = input.fileName.toLowerCase();
  if (lower.includes("htdemucs")) {
    return !htdemucsLicenseAllowsDownload(
      input.htdemucsAccepted,
      input.settingsHtdemucs,
    );
  }
  return !licenseAllowsDownload(input.yue2Accepted, input.settingsYue2);
}

export function downloadSequentialLead(
  progress: InstallProgress | null,
  rows: FileRow[],
): string | null {
  const ordinal = downloadProgressOrdinal(progress, rows);
  if (!ordinal || ordinal.total === 0) return null;
  return t("firstLaunch.download.leadSequential", ordinal);
}

/** Nom de fichier cible pour l’état « Échec », y compris après un 2e événement sans `fileName` (#202 / installer). */
export function resolveInstallErrorFileName(progress: InstallProgress | null): string | null {
  if (!progress || progress.state !== "error") return null;
  const fromError = progress.error?.fileName ?? progress.fileName ?? null;
  if (fromError) return fromError;
  const label = progress.label?.trim();
  if (label && planFileNameMatchesLabel(label)) return label;
  return null;
}

function planFileNameMatchesLabel(label: string): boolean {
  return label.includes(".") || label.startsWith("yue2-") || label.startsWith("htdemucs");
}

/** Fusionne les événements `setup-progress` (le backend réémet parfois l’erreur sans `fileName`). */
export function mergeInstallProgress(
  prev: InstallProgress | null,
  next: InstallProgress,
): InstallProgress {
  if (next.state !== "error") return next;
  const prevName =
    prev?.error?.fileName ??
    prev?.fileName ??
    (prev?.state === "downloading" || prev?.state === "preparing" ? prev.fileName : null) ??
    null;
  const nextName = next.error?.fileName ?? next.fileName ?? null;
  const fileName = nextName ?? prevName ?? undefined;
  const error = next.error
    ? {
        ...next.error,
        fileName: next.error.fileName ?? fileName ?? undefined,
      }
    : next.error;
  return {
    ...next,
    fileName: next.fileName ?? fileName,
    error,
  };
}

export function fileRowNeedsRetry(status: FileRowStatus): boolean {
  return status === "error" || status === "partial";
}

export function resolveFirstLaunchView(input: {
  loading: boolean;
  gpu: SetupGpuInfo | null;
  plan: InstallPlan | null;
  progress: InstallProgress | null;
  busy: boolean;
  interruptDismissed: boolean;
}): FirstLaunchView {
  if (input.loading) return "loading";
  const state = input.progress?.state;
  if (input.busy || state === "downloading" || state === "preparing") {
    return "download";
  }
  if (state === "error") return "interrupted";
  if (input.plan?.hasPartialDownloads && !input.interruptDismissed) {
    return "interrupted";
  }
  const kind = input.gpu?.accelerationKind ?? "none";
  if (kind === "appleMetal" || input.gpu?.accelerationAvailable) return "gpu";
  return "noGpu";
}

export function normalizeAcceleration(kind: AccelerationKind | undefined): "nvidiaCuda" | "appleMetal" | "none" {
  if (kind === "appleMetal") return "appleMetal";
  if (kind === "nvidiaCuda") return "nvidiaCuda";
  return "none";
}

export function detectHeadline(kind: AccelerationKind | undefined): {
  status: string;
  detail: string;
  sub: string;
} {
  const accel = normalizeAcceleration(kind);
  switch (accel) {
    case "appleMetal":
      return {
        status: t("firstLaunch.gpu.headline.metal.status"),
        detail: t("firstLaunch.gpu.headline.metal.detail"),
        sub: t("firstLaunch.gpu.headline.metal.sub"),
      };
    case "nvidiaCuda":
      return {
        status: t("firstLaunch.gpu.headline.nvidia.status"),
        detail: t("firstLaunch.gpu.headline.nvidia.detail"),
        sub: t("firstLaunch.gpu.headline.nvidia.sub"),
      };
    case "none":
      return {
        status: t("firstLaunch.gpu.headline.none.status"),
        detail: t("firstLaunch.gpu.headline.none.detail"),
        sub: t("firstLaunch.gpu.headline.none.sub"),
      };
    default: {
      const _exhaustive: never = accel;
      return _exhaustive;
    }
  }
}

export function gpuDetailLine(gpu: SetupGpuInfo): string {
  const headline = detectHeadline(gpu.accelerationKind);
  if (gpu.accelerationKind === "appleMetal") {
    return headline.detail;
  }
  const name = gpu.gpuName?.trim() || headline.detail;
  const vram = formatVramGo(gpu.vramMib);
  return vram ? t("firstLaunch.gpu.detailWithVram", { name, vram }) : name;
}

/** Libellé de recommandation pack — dérivé des champs GPU (i18n), pas du FR backend. */
export function suggestedPackReasonCopy(gpu: SetupGpuInfo): string {
  const accel = normalizeAcceleration(gpu.accelerationKind);
  const threshold = String(VRAM_Q8_THRESHOLD_MIB / 1024);
  switch (accel) {
    case "appleMetal":
      return t("firstLaunch.gpu.reason.metal");
    case "nvidiaCuda": {
      const vramMib = gpu.vramMib;
      if (vramMib != null && vramMib >= VRAM_Q8_THRESHOLD_MIB) {
        return t("firstLaunch.gpu.reason.q8", {
          vram: String(Math.floor(vramMib / 1024)),
          threshold,
        });
      }
      if (vramMib != null && vramMib > 0) {
        return t("firstLaunch.gpu.reason.q4Below", {
          vram: String(Math.floor(vramMib / 1024)),
          threshold,
        });
      }
      return t("firstLaunch.gpu.reason.nvidiaNoVram");
    }
    case "none":
      return t("firstLaunch.gpu.reason.none");
    default: {
      const _exhaustive: never = accel;
      return _exhaustive;
    }
  }
}

export function normalizeInstallCause(
  cause: InstallErrorCause | undefined,
): "network" | "diskFull" | "hashInvalid" | "http" | "other" {
  if (cause === "network" || cause === "diskFull" || cause === "hashInvalid" || cause === "http") {
    return cause;
  }
  return "other";
}

export function installErrorCopy(error: InstallErrorInfo | null | undefined): InstallErrorCopy {
  const receivedHint = t("firstLaunch.error.receivedHint");
  const cause = normalizeInstallCause(error?.cause);
  switch (cause) {
    case "network": {
      const fileTitle = error?.fileName ? fileMeta(error.fileName).title : null;
      return {
        title: fileTitle
          ? t("firstLaunch.error.network.titleNamed", { fileName: fileTitle })
          : t("firstLaunch.error.network.title"),
        body: t("firstLaunch.error.network.body", { receivedHint }),
        steps: [
          t("firstLaunch.error.network.step1"),
          t("firstLaunch.error.network.step2"),
        ],
      };
    }
    case "diskFull":
      return {
        title: t("firstLaunch.error.diskFull.title"),
        body: t("firstLaunch.error.diskFull.body", { receivedHint }),
        steps: [
          t("firstLaunch.error.diskFull.step1"),
          t("firstLaunch.error.diskFull.step2"),
        ],
      };
    case "hashInvalid":
      return {
        title: t("firstLaunch.error.hashInvalid.title"),
        body: t("firstLaunch.error.hashInvalid.body"),
        steps: [
          t("firstLaunch.error.hashInvalid.step1"),
          t("firstLaunch.error.hashInvalid.step2"),
        ],
      };
    case "http":
      return {
        title: t("firstLaunch.error.http.title"),
        body: t("firstLaunch.error.http.body", {
          message: t("firstLaunch.error.http.messageFallback"),
          receivedHint,
        }),
        steps: [
          t("firstLaunch.error.http.step1"),
          t("firstLaunch.error.http.step2"),
        ],
      };
    case "other":
      return {
        title: t("firstLaunch.error.other.title"),
        body: t("firstLaunch.error.other.body", {
          message: t("firstLaunch.error.other.messageFallback"),
          receivedHint,
        }),
        steps: [
          t("firstLaunch.error.other.step1"),
          t("firstLaunch.error.other.step2"),
        ],
      };
    default: {
      const _exhaustive: never = cause;
      return _exhaustive;
    }
  }
}

export function formatDownloadPercent(percent: number): string {
  return new Intl.NumberFormat(profileLocale(), { style: "percent", maximumFractionDigits: 0 })
    .format(Math.min(100, Math.max(0, percent)) / 100);
}

/** Libellé secondaire « À reprendre » (même assemblage que `FileStatusLabel`). */
export function remainingAfterResumeLabel(
  etaSeconds: number | null | undefined,
  etaIsEstimate: boolean,
): string {
  if (etaSeconds == null || !Number.isFinite(etaSeconds) || etaSeconds < 0) {
    return formatEtaFr(etaSeconds, etaIsEstimate);
  }
  return t("firstLaunch.status.remainingAfterResume", {
    eta: formatEtaFr(etaSeconds, etaIsEstimate),
  });
}

/** Texte aria-live du panneau téléchargement (même assemblage que l’écran). */
export function downloadLiveAnnouncementText(input: {
  lead: string | null;
  activeTitle: string | null;
  errorCount: number;
}): string {
  const chunks: string[] = [];
  if (input.lead) chunks.push(input.lead);
  if (input.activeTitle) {
    chunks.push(t("firstLaunch.live.activeFile", { title: input.activeTitle }));
  }
  if (input.errorCount > 0) {
    chunks.push(t("firstLaunch.live.errors", { count: input.errorCount }));
  }
  return chunks.filter(Boolean).join(". ");
}

function rowPercent(received: number, total: number | null): number {
  if (!total || total <= 0) return received > 0 ? 1 : 0;
  return Math.min(100, Math.round((received / total) * 100));
}

export function buildFileRows(
  plan: InstallPlan | null,
  progress: InstallProgress | null,
): FileRow[] {
  if (!plan) return [];
  const activeName = progress?.fileName ?? progress?.label ?? null;
  const downloading = progress?.state === "downloading" || progress?.state === "preparing";
  const errored = progress?.state === "error";
  const errorName = resolveInstallErrorFileName(progress);

  return plan.files.map((file) => {
    const meta = fileMeta(file.name);
    let received = file.receivedBytes;
    let total = file.totalBytes ?? null;
    let status: FileRowStatus = file.status === "complete"
      ? "complete"
      : file.status === "partial"
        ? "partial"
        : "missing";

    const isActive = Boolean(
      activeName &&
        (file.name === activeName ||
          file.name.includes(activeName) ||
          activeName.includes(file.name)),
    );

    if (downloading && isActive) {
      received = progress?.receivedBytes ?? received;
      total = progress?.totalBytes ?? total;
      status = "active";
    } else if (errored && errorName && (file.name === errorName || file.name.includes(errorName))) {
      status = "error";
    } else if (status === "missing" && downloading) {
      status = "waiting";
    } else if (status === "missing" && (errored || plan.hasPartialDownloads)) {
      status = "waiting";
    }

    return {
      name: file.name,
      title: meta.title,
      hint: meta.hint,
      status,
      receivedBytes: received,
      totalBytes: total,
      percent: rowPercent(received, total),
      bytesPerSec: downloading && isActive ? progress?.bytesPerSec ?? null : null,
    };
  });
}

export function overallReceived(plan: InstallPlan | null, progress: InstallProgress | null): number {
  if (progress?.overallReceivedBytes != null) return progress.overallReceivedBytes;
  if (!plan) return 0;
  return plan.files.reduce((sum, file) => {
    if (file.status === "complete") return sum + (file.totalBytes ?? file.receivedBytes);
    return sum + file.receivedBytes;
  }, 0);
}

export function overallTotal(plan: InstallPlan | null, progress: InstallProgress | null): number | null {
  if (progress?.overallTotalBytes != null) return progress.overallTotalBytes;
  if (!plan) return null;
  let total = 0;
  for (const file of plan.files) {
    if (file.totalBytes == null) return null;
    total += file.totalBytes;
  }
  return total;
}

export function summarizePartial(files: InstallFilePlan[]): { received: number; of: number | null } {
  let received = 0;
  let of = 0;
  let known = true;
  for (const file of files) {
    received += file.receivedBytes;
    if (file.totalBytes == null) known = false;
    else of += file.totalBytes;
  }
  return { received, of: known ? of : null };
}

export type BrowserDemoFixture = {
  gpu: SetupGpuInfo;
  pack: ModelPack;
  plan: InstallPlan;
  progress: InstallProgress | null;
  yue2LicenseAccepted: boolean;
  htdemucsLicenseAccepted: boolean;
};

export function demoSetupGpu(kind: "nvidiaCuda" | "appleMetal" | "none"): SetupGpuInfo {
  if (kind === "appleMetal") {
    return {
      accelerationKind: "appleMetal",
      gpuName: "Apple Metal",
      driverVersion: null,
      vramMib: null,
      suggestedPack: "q4",
      suggestedPackReasonFr:
        "Apple Metal est disponible sur ce Mac. Le pack Q4 est recommandé par défaut (mémoire unifiée non mesurée par l’assistant).",
      accelerationAvailable: true,
    };
  }
  if (kind === "none") {
    return {
      accelerationKind: "none",
      gpuName: null,
      driverVersion: null,
      vramMib: null,
      suggestedPack: "q4",
      suggestedPackReasonFr: "Aucun GPU compatible détecté.",
      accelerationAvailable: false,
    };
  }
  return {
    accelerationKind: "nvidiaCuda",
    gpuName: "NVIDIA GeForce RTX 4060",
    driverVersion: "560.35",
    vramMib: 8188,
    suggestedPack: "q4",
    suggestedPackReasonFr:
      "VRAM détectée : 8 Go — en dessous du seuil de 12 Go pour le pack Q8 ; Q4 recommandé.",
    accelerationAvailable: true,
  };
}

function demoPreacceptLicenses(hash: string): boolean {
  return (
    hash === "download" ||
    hash === "dl" ||
    hash === "telechargement" ||
    hash === "d" ||
    hash === "c" ||
    hash === "interrompu" ||
    hash === "error-double" ||
    hash === "reprise" ||
    hash === "partial"
  );
}

/** Fixtures navigateur (hash `#a` / `#metal` / `#b` / `#c` / `#download`) hors runtime Tauri. */
export function browserDemoFromHash(hashRaw?: string): BrowserDemoFixture {
  const hash = (hashRaw ?? globalThis.location?.hash ?? "").replace(/^#/, "");
  const metal = hash === "metal";
  const none = hash === "b" || hash === "nogpu";
  const licenseBlocked =
    hash === "blocked-license" || hash === "licence" || hash === "license-blocked";
  const interrupted = hash === "c" || hash === "interrompu" || hash === "error-double";
  const partialResume = hash === "reprise" || hash === "partial";
  const downloading =
    hash === "download" ||
    hash === "dl" ||
    hash === "telechargement" ||
    hash === "d" ||
    licenseBlocked;
  const gpu = demoSetupGpu(metal ? "appleMetal" : none ? "none" : "nvidiaCuda");
  const pack = downloading && !licenseBlocked ? "q8" : parsePack(gpu.suggestedPack);
  const licensesOk = demoPreacceptLicenses(hash);
  const progressForHash = (): InstallProgress | null => {
    if (hash === "error-double") return demoProgressErrorDoubleEmitFinal();
    if (interrupted) return demoProgressErrorDoubleEmitFinal();
    if (partialResume) return demoProgressPartialResumeLabel();
    if (licenseBlocked) return demoProgressDownloading("q8");
    if (downloading) return demoProgressDownloading(pack);
    return null;
  };
  return {
    gpu: downloading && !licenseBlocked ? { ...gpu, suggestedPack: "q8" } : gpu,
    pack,
    plan: demoInstallPlan(
      pack,
      interrupted || partialResume,
      downloading && !licenseBlocked,
    ),
    progress: progressForHash(),
    yue2LicenseAccepted: licenseBlocked ? true : licensesOk,
    htdemucsLicenseAccepted: licenseBlocked ? false : licensesOk,
  };
}

export function demoInstallPlan(
  pack: ModelPack,
  interrupted: boolean,
  downloading = false,
): InstallPlan {
  const model = pack === "q8" ? "yue2-3b-q8_0.gguf" : "yue2-3b-q4_0.gguf";
  const modelTotal = packModelBytes(pack);
  const modelReceived = interrupted
    ? Math.round(modelTotal * 0.43)
    : downloading
      ? Math.round(modelTotal * 0.99)
      : 0;
  const done = interrupted || downloading;
  // Real installer artifact names (`installer::artifacts` / pins).
  const files: InstallFilePlan[] = [
    {
      name: "audio-v0.9.1-bin-ubuntu-x64-cuda12.8-colab.tar.gz",
      status: done ? "complete" : "missing",
      totalBytes: 225_245_487,
      receivedBytes: done ? 225_245_487 : 0,
      remainingBytes: done ? 0 : 225_245_487,
    },
    {
      name: "yue2-model-config.json",
      status: downloading ? "complete" : "missing",
      totalBytes: 959,
      receivedBytes: downloading ? 959 : 0,
      remainingBytes: downloading ? 0 : 959,
    },
    {
      name: model,
      status: interrupted ? "partial" : downloading ? "partial" : "missing",
      totalBytes: modelTotal,
      receivedBytes: modelReceived,
      remainingBytes: modelTotal - modelReceived,
    },
    {
      name: "yue2-vae-f16.gguf",
      status: "missing",
      totalBytes: 265_218_656,
      receivedBytes: 0,
      remainingBytes: 265_218_656,
    },
    {
      name: "yue2-qwen.tiktoken",
      status: "missing",
      totalBytes: 2_561_218,
      receivedBytes: 0,
      remainingBytes: 2_561_218,
    },
    {
      name: "htdemucs-q8_0.gguf",
      status: "missing",
      totalBytes: 61_940_768,
      receivedBytes: 0,
      remainingBytes: 61_940_768,
    },
  ];
  // Classic 4-file plan for GPU / interrupted; expanded list for `#download` (#202).
  const useFiles = downloading
    ? files
    : files.filter(
        (f) => f.name !== "yue2-model-config.json" && f.name !== "yue2-qwen.tiktoken",
      );
  return {
    pack,
    fileCount: useFiles.length,
    bytesToDownload: useFiles.reduce((sum, file) => sum + file.remainingBytes, 0),
    bytesKnown: true,
    hasPartialDownloads: interrupted,
    files: useFiles,
  };
}

export function demoProgressError(): InstallProgress {
  const fileName = "yue2-3b-q4_0.gguf";
  return {
    state: "error",
    label: fileName,
    fileIndex: 2,
    fileCount: 4,
    receivedBytes: Math.round(YUE2_Q4_BYTES * 0.43),
    totalBytes: YUE2_Q4_BYTES,
    fileName,
    bytesPerSec: 0,
    etaSeconds: 85,
    etaIsEstimate: true,
    overallReceivedBytes: Math.round(YUE2_Q4_BYTES * 0.43) + 225_245_487,
    overallTotalBytes: YUE2_Q4_BYTES + 225_245_487 + 265_218_656 + 61_940_768,
    overallEtaIsEstimate: true,
    error: {
      message: t("firstLaunch.error.network.demoMessage"),
      cause: "network",
      fileName,
    },
  };
}

/** 2e événement `install()` après `install_inner` : erreur sans `fileName` (#202). */
export function demoProgressErrorDoubleEmitFinal(): InstallProgress {
  const first = demoProgressError();
  return mergeInstallProgress(first, {
    ...first,
    fileName: undefined,
    error: {
      ...first.error!,
      fileName: undefined,
    },
  });
}

/** Fixture `#reprise` : ligne partielle + estimation (vue interrompue, sans ligne Échec). */
export function demoProgressPartialResumeLabel(): InstallProgress {
  return {
    state: "error",
    label: "",
    fileIndex: 2,
    fileCount: 4,
    receivedBytes: 0,
    etaSeconds: 85,
    etaIsEstimate: true,
    error: {
      message: t("firstLaunch.error.network.demoMessage"),
      cause: "network",
    },
  };
}

/** Fixture `#download` : YuE2 actif ~99 %, suivants en file (#202). */
export function demoProgressDownloading(pack: ModelPack = "q8"): InstallProgress {
  const model = pack === "q8" ? "yue2-3b-q8_0.gguf" : "yue2-3b-q4_0.gguf";
  const modelTotal = packModelBytes(pack);
  const received = Math.round(modelTotal * 0.99);
  const engine = 225_245_487 + 959;
  const rest = 265_218_656 + 2_561_218 + 61_940_768;
  return {
    state: "downloading",
    label: model,
    fileIndex: 3,
    fileCount: 6,
    receivedBytes: received,
    totalBytes: modelTotal,
    fileName: model,
    bytesPerSec: 48 * 1024 * 1024,
    etaSeconds: 12,
    etaIsEstimate: true,
    overallReceivedBytes: engine + received,
    overallTotalBytes: engine + modelTotal + rest,
    overallEtaIsEstimate: true,
  };
}
