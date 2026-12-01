import { t } from "../ui/i18n";

const TECHNICAL_ERROR_PATTERNS = [
  /\bHTTP\s+\d{3}\b/i,
  /\b(?:server_error|invalid_argument|request_failed)\b/i,
  /\b(?:ENOENT|EACCES|EIO|os error \d+|0x[\da-f]{8})\b/i,
  /\b(?:NotFound|PermissionDenied|ConnectionRefused|TimedOut|InvalidData|AlreadyExists)\b/i,
  /\b(?:raw_os_error|kind|code)\s*[:=]/i,
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|DOMException)\s*:/i,
  /\b(?:failed|failure)\b/i,
  /^\s*(?:error|exception|échec|erreur)\s*[:—-]/i,
  /\b[a-z][a-z\d_]*\.[a-z][a-z\d_]*\s+(?:must|was|is|should|failed|cannot|not)\b/i,
  /(?:stack backtrace:|traceback \(most recent call last\)|\bpanicked at\b)/i,
  /"error"\s*:\s*\{/i,
  /\b(?:std|serde|tokio|tauri|rusqlite)::[\w:]+/i,
  /(?:[A-Z]:\\|\.rs:\d+:\d+|at [\w./-]+:\d+:\d+)/i,
];

const MAX_ERROR_DETAILS_LENGTH = 4000;
const YUE2_MODEL_UNAVAILABLE = /(?:yue2\.)?model_gguf\s+(?:file does not exist|must be relative to the yue2 model root)/i;
const YUE2_MEMORY_ALLOCATION_FAILED = /failed to allocate yue2 ar prefix-state graph/i;
const DISK_FULL = /(?:\bos error 112\b|\bERROR_DISK_FULL\b|\bno space left on device\b|\bdisk is full\b|\bnot enough space\b|espace insuffisant sur le disque)/i;
const PROJECT_DATABASE_UNAVAILABLE = /unable to open database file/i;
const LOCAL_AUDIO_RUNTIME_UNAVAILABLE =
  /error sending request for url\s*\(\s*https?:\/\/(?:127\.0\.0\.1|localhost):\d+\//i;

const ACE_STEP_RECOVERY = [
  [/^Lisez et acceptez l’information de licence ACE-Step/i, "error.aceStepLicense"],
  [/^(?:Les poids ACE-Step sont absents ou incomplets|Poids ACE-Step absents\s*:)/i, "error.aceStepModelUnavailable"],
  [/^Avant une génération ACE-Step dans le profil Commercial/i, "error.aceStepCommercialNotice"],
  [/^ACE-Step génère l’audio depuis un prompt;/i, "error.aceStepScoreUnsupported"],
] as const satisfies ReadonlyArray<readonly [RegExp, Parameters<typeof t>[0]]>;

function boundedDetails(message: string): string {
  return message.length > MAX_ERROR_DETAILS_LENGTH
    ? `${message.slice(0, MAX_ERROR_DETAILS_LENGTH)}\n…`
    : message;
}

export type ErrorPresentation = {
  message: string;
  details?: string;
};

export function presentGlobalError(rawMessage: string): ErrorPresentation {
  const message = rawMessage.trim();
  if (!message) return { message: t("error.actionFailed") };

  const separationRecoveryMessage = t("separate.run.failed");
  const separationDetailsPrefix = `${separationRecoveryMessage}\n\n`;
  if (message.startsWith(separationDetailsPrefix)) {
    const details = message.slice(separationDetailsPrefix.length).trim();
    return {
      message: separationRecoveryMessage,
      ...(details ? { details: boundedDetails(details) } : {}),
    };
  }

  if (YUE2_MODEL_UNAVAILABLE.test(message)) {
    return {
      message: t("error.yue2ModelUnavailable"),
      details: boundedDetails(message),
    };
  }

  if (YUE2_MEMORY_ALLOCATION_FAILED.test(message)) {
    return {
      message: t("error.yue2MemoryAllocation"),
      details: boundedDetails(message),
    };
  }

  for (const [pattern, recoveryKey] of ACE_STEP_RECOVERY) {
    if (pattern.test(message)) {
      return { message: t(recoveryKey), details: boundedDetails(message) };
    }
  }

  if (DISK_FULL.test(message)) {
    return {
      message: t("error.diskFull"),
      details: boundedDetails(message),
    };
  }

  if (PROJECT_DATABASE_UNAVAILABLE.test(message)) {
    return {
      message: t("error.projectStorageUnavailable"),
      details: boundedDetails(message),
    };
  }

  if (LOCAL_AUDIO_RUNTIME_UNAVAILABLE.test(message)) {
    return {
      message: t("error.audioRuntimeUnavailable"),
      details: boundedDetails(message),
    };
  }

  if (!TECHNICAL_ERROR_PATTERNS.some((pattern) => pattern.test(message))) {
    return { message };
  }

  return {
    message: t("error.actionFailed"),
    details: boundedDetails(message),
  };
}
