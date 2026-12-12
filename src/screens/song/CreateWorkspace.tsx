import { useEffect, useRef, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { t } from "../../ui/i18n";
import type { FormInput } from "../../lib/types";
import type { ScoreGate } from "../../lib/score";
import {
  advancedSettingsIntro,
  advancedSettingsTitle,
  DURATION_SEC_MAX,
  DURATION_SEC_MIN,
  DURATION_SEC_STEP,
  formatDurationLabel,
  METERS,
  snapDurationSec,
  soundSummaryValue,
  primaryFormError,
  TONIC_LABELS,
  TONICS,
  workspaceIntro,
  workspaceTitle,
  type AdvancedSettingsPage, FormFieldErrors
} from "./shared";

const VOCAL_STYLE_CUE = /\b(vocal(?:s|ist|ists)?|voices?|sing(?:ing|er|ers)?|sung|growl(?:s|ing|ed)?|spoken(?:\s+word)?|choir|rapping|rapper(?:s)?|chant(?:er|é|ée|eur|euse)?|voix|paroles|chanteur|chanteuse)\b/gi;
const NEGATED_VOCAL_CUE = /(?:\bno\b|\bnot\b|\bwithout\b|\bavoid(?:ing)?\b|\bexclude(?:d|ing)?\b|\bremove(?:d)?\b|\bsans\b|\bpas\s+de\b|\baucun(?:e)?\b|\bnon\b|\béviter\b|\bretirer\b)\s+(?:(?:any|the|a|male|female|lead|background|les?|des)\s+){0,2}$/i;

function findInstrumentalVocalCue(style: string): string | null {
  for (const match of style.matchAll(VOCAL_STYLE_CUE)) {
    const index = match.index ?? 0;
    const prefix = style.slice(Math.max(0, index - 40), index);
    if (!NEGATED_VOCAL_CUE.test(prefix)) return match[0];
  }
  return null;
}

/** Onglet Create : formulaire de génération, réglages avancés et reprise. */
type CreateWorkspaceProps = {
  advancedSettingsPage: AdvancedSettingsPage;
  advancedSummary: string;
  busy: boolean;
  form: FormInput;
  formFieldErrors: FormFieldErrors;
  onGenerate: () => Promise<void>;
  onOpenInstrumentalSettings: () => void;
  onOpenVocalRemovalSettings: () => void;
  scoreGate: ScoreGate;
  setAdvancedSettingsPage: Dispatch<SetStateAction<AdvancedSettingsPage>>;
  setForm: (patch: Partial<FormInput>) => void;
  showScoreSettings: boolean;
  instrumentalPackState: "active" | "installed" | "missing" | "unknown";
  showVocalRemovalGuidance: boolean;
  showInstrumentalPackGuidance: boolean;
  showFormErrors: boolean;
  recentTake?: ReactNode;
};

export function CreateWorkspace({
  advancedSettingsPage,
  advancedSummary,
  busy,
  form,
  formFieldErrors,
  onGenerate,
  onOpenInstrumentalSettings,
  onOpenVocalRemovalSettings,
  scoreGate,
  setAdvancedSettingsPage,
  setForm,
  showScoreSettings,
  instrumentalPackState,
  showVocalRemovalGuidance,
  showInstrumentalPackGuidance,
  showFormErrors,
  recentTake,
}: CreateWorkspaceProps) {
  const titleFieldRef = useRef<HTMLInputElement>(null);
  const styleFieldRef = useRef<HTMLTextAreaElement>(null);
  const lyricsFieldRef = useRef<HTMLTextAreaElement>(null);
  const durationFieldRef = useRef<HTMLInputElement>(null);
  const generationBlockedReason = primaryFormError(formFieldErrors);
  const visibleAdvancedSettingsPage =
    advancedSettingsPage === "plan" && !showScoreSettings
      ? "index"
      : advancedSettingsPage;
  const settingsHeadingRef = useRef<HTMLHeadingElement>(null);
  const previousSettingsPageRef = useRef(visibleAdvancedSettingsPage);
  const instrumentalVocalCue = form.instrumentalMode
    ? findInstrumentalVocalCue(form.style)
    : null;

  useEffect(() => {
    if (previousSettingsPageRef.current === visibleAdvancedSettingsPage) return;
    previousSettingsPageRef.current = visibleAdvancedSettingsPage;
    settingsHeadingRef.current?.focus();
  }, [visibleAdvancedSettingsPage]);

  function focusFirstInvalidField() {
    const firstInvalid = [
      formFieldErrors.title ? titleFieldRef.current : null,
      formFieldErrors.style ? styleFieldRef.current : null,
      formFieldErrors.lyrics ? lyricsFieldRef.current : null,
      formFieldErrors.duration ? durationFieldRef.current : null,
    ].find((field) => field && !field.disabled);
    firstInvalid?.focus();
  }

  function requestGeneration() {
    const hasFieldErrors = Boolean(generationBlockedReason);
    void onGenerate();
    if (hasFieldErrors) window.requestAnimationFrame(focusFirstInvalidField);
  }

  return (
    <section
      className="song-workspace-panel song-create-panel"
      role="tabpanel"
      id="song-panel-create"
      aria-labelledby="song-tab-create"
    >
      <div className="song-form song-create-form">
        <header className="song-form-heading song-workspace-heading">
          {visibleAdvancedSettingsPage !== null && (
            <button
              type="button"
              className="btn ghost form-page-back"
              onClick={() =>
                setAdvancedSettingsPage(
                  visibleAdvancedSettingsPage === "index" ? null : "index",
                )
              }
            >
              {visibleAdvancedSettingsPage === "index"
                ? t("form.backToSong")
                : t("form.backToAdvanced")}
            </button>
          )}
          <h2
            ref={settingsHeadingRef}
            tabIndex={-1}
          >
            {visibleAdvancedSettingsPage === null
              ? workspaceTitle("create")
              : advancedSettingsTitle(visibleAdvancedSettingsPage)}
          </h2>
          <p className="hint">
            {visibleAdvancedSettingsPage === null
              ? workspaceIntro("create")
              : advancedSettingsIntro(visibleAdvancedSettingsPage)}
          </p>
        </header>

        {visibleAdvancedSettingsPage === null && recentTake}
        {visibleAdvancedSettingsPage === null && (
          <div className="song-primary-settings song-create-layout">
            <div className="song-create-main">
              <label className="form-field">
                {t("form.title")}
                <input
                  id="create-title"
                  ref={titleFieldRef}
                  value={form.title}
                  onChange={(e) => setForm({ title: e.target.value })}
                  maxLength={120}
                  aria-invalid={showFormErrors && Boolean(formFieldErrors.title) ? true : undefined}
                  aria-describedby={showFormErrors && formFieldErrors.title ? "create-title-error" : undefined}
                />
                {showFormErrors && formFieldErrors.title && (
                  <span id="create-title-error" className="hint error">
                    {formFieldErrors.title}
                  </span>
                )}
              </label>
              <label className="form-field form-field-style">
                {t("form.style")}
                <textarea
                  id="create-style"
                  ref={styleFieldRef}
                  value={form.style}
                  onChange={(e) => setForm({ style: e.target.value })}
                  rows={3}
                  aria-invalid={showFormErrors && Boolean(formFieldErrors.style) ? true : undefined}
                  aria-describedby={showFormErrors && formFieldErrors.style ? "create-style-error" : undefined}
                />
                <span className="counter">{form.style.length}/1000</span>
                <span className="hint">
                  {t(
                    form.instrumentalMode
                      ? "form.style.hintInstrumental"
                      : "form.style.hint",
                  )}
                </span>
                {instrumentalVocalCue && (
                  <span className="hint warn instrumental-style-warning" role="status" aria-live="polite">
                    {t("form.style.instrumentalVocalWarning")}
                  </span>
                )}
                {showFormErrors && formFieldErrors.style && (
                  <span id="create-style-error" className="hint error">
                    {formFieldErrors.style}
                  </span>
                )}
              </label>
              <label className="form-field form-field-lyrics">
                {t(
                  form.instrumentalMode
                    ? "form.lyrics.optional"
                    : "form.lyrics",
                )}
                <textarea
                  id="create-lyrics"
                  ref={lyricsFieldRef}
                  value={form.lyrics}
                  disabled={form.instrumentalMode}
                  onChange={(e) => setForm({ lyrics: e.target.value })}
                  rows={8}
                  placeholder={
                    form.instrumentalMode
                      ? t("form.lyrics.instrumentalPlaceholder")
                      : undefined
                  }
                  aria-invalid={showFormErrors && Boolean(formFieldErrors.lyrics) ? true : undefined}
                  aria-describedby={showFormErrors && formFieldErrors.lyrics ? "create-lyrics-error" : undefined}
                />
                <span className="counter">{form.lyrics.length}/4000</span>
                <span className="hint">
                  {t(
                    form.instrumentalMode
                      ? "form.lyrics.tagsInstrumental"
                      : "form.lyrics.tags",
                  )}
                </span>
                {showFormErrors && formFieldErrors.lyrics && (
                  <span id="create-lyrics-error" className="hint error">
                    {formFieldErrors.lyrics}
                  </span>
                )}
              </label>
            </div>

            <section className="song-create-side" aria-labelledby="create-options-heading">
              <h3 id="create-options-heading" className="song-create-side-title">
                {t("form.create.options")}
              </h3>
              <div className="song-create-side-body">
                <label className="instrumental-choice">
                  <input
                    type="checkbox"
                    checked={form.instrumentalMode}
                    onChange={(e) =>
                      setForm({ instrumentalMode: e.target.checked })
                    }
                  />
                  <span>
                    <strong>{t("form.instrumental")}</strong>
                    <small>{t("form.instrumental.hint")}</small>
                  </span>
                </label>
                {form.instrumentalMode &&
                  (showVocalRemovalGuidance || showInstrumentalPackGuidance) && (
                  <div className="hint instrumental-pack-guidance">
                    {showVocalRemovalGuidance && (
                      <>
                        <p>{t("form.instrumental.vocalRemovalHelp")}</p>
                        <button
                          type="button"
                          className="btn ghost"
                          onClick={onOpenVocalRemovalSettings}
                        >
                          {t("form.instrumental.vocalRemovalSettings")}
                        </button>
                      </>
                    )}
                    {showInstrumentalPackGuidance && (
                      <>
                        <p>
                          {t(
                            instrumentalPackState === "active"
                              ? "form.instrumental.packActive"
                              : instrumentalPackState === "installed"
                                ? "form.instrumental.packInstalled"
                                : "form.instrumental.packHint",
                          )}
                        </p>
                        <button
                          type="button"
                          className="btn ghost"
                          onClick={onOpenInstrumentalSettings}
                        >
                          {t(
                            instrumentalPackState === "active"
                              ? "form.instrumental.managePackSettings"
                              : "form.instrumental.openPackSettings",
                          )}
                        </button>
                      </>
                    )}
                  </div>
                )}
                <button
                  type="button"
                  className="form-advanced-entry"
                  onClick={() => setAdvancedSettingsPage("index")}
                >
                  <span className="form-advanced-entry-title">
                    {t("form.advanced")}
                  </span>
                  <span className="hint">{t("form.advanced.cardHint")}</span>
                  <span className="form-advanced-summary">{advancedSummary}</span>
                  <svg className="form-advanced-entry-chevron" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                    <path d="m8 5 5 5-5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              </div>

              <div className="song-actions song-actions-sticky song-create-generate">
                {generationBlockedReason && <p className="hint" id="create-generation-reason">{generationBlockedReason}</p>}
                {scoreGate.error && (
                  <p className="hint error">{scoreGate.error}</p>
                )}
                {scoreGate.abc && !scoreGate.error && (
                  <p className="hint ok">{t("score.willSendAbc")}</p>
                )}
                <div className="btn-row song-actions-primary">
                  <button
                    type="button"
                    className="btn primary song-create-generate-btn"
                    disabled={busy || Boolean(scoreGate.error)}
                    aria-describedby={generationBlockedReason ? "create-generation-reason" : undefined}
                    onClick={requestGeneration}
                    aria-keyshortcuts="Control+Enter"
                  >
                    {t("generate.button")}
                  </button>
                  <kbd className="hint song-create-generate-shortcut">{t("generate.shortcut")}</kbd>
                </div>
              </div>
            </section>
          </div>
        )}

        {visibleAdvancedSettingsPage === "index" && (
          <nav
            className="form-parameter-grid"
            aria-label={t("form.advanced")}
          >
            <FormParameterCard
              title={t("form.parameter.sound.title")}
              description={t("form.parameter.sound.cardHint")}
              value={soundSummaryValue(form)}
              onClick={() => setAdvancedSettingsPage("sound")}
            />
            {showScoreSettings && (
              <FormParameterCard
                title={t("form.plan")}
                description={t("form.parameter.plan.cardHint")}
                value={t(
                  form.cot === "off"
                    ? "form.plan.off"
                    : form.cot === "melody"
                      ? "form.plan.melody"
                      : "form.plan.full",
                )}
                onClick={() => setAdvancedSettingsPage("plan")}
              />
            )}
            <FormParameterCard
              title={t("form.key")}
              description={t("form.parameter.key.cardHint")}
              value={
                form.key
                  ? `${TONIC_LABELS[form.key.tonic] ?? form.key.tonic} · ${t(form.key.mode === "minor" ? "form.key.minor" : "form.key.major")}`
                  : t("form.automatic")
              }
              onClick={() => setAdvancedSettingsPage("key")}
            />
            <FormParameterCard
              title={t("form.meter")}
              description={t("form.parameter.meter.cardHint")}
              value={
                form.meter
                  ? `${form.meter.numerator}/${form.meter.denominator}`
                  : t("form.automatic")
              }
              onClick={() => setAdvancedSettingsPage("meter")}
            />
            <FormParameterCard
              title={t("form.seed")}
              description={t("form.parameter.seed.cardHint")}
              value={
                form.seed == null
                  ? t("form.automatic")
                  : String(form.seed)
              }
              onClick={() => setAdvancedSettingsPage("seed")}
            />
          </nav>
        )}

        {visibleAdvancedSettingsPage === "sound" && (
          <section className="form-parameter-page">
            <fieldset className="form-section">
              <legend>{t("form.section.sound")}</legend>
              <div className="form-grid">
                <label className="form-field">
                  {t("form.language")}
                  <input
                    placeholder={t("form.language.placeholder")}
                    value={form.singingLanguage ?? ""}
                    disabled={form.instrumentalMode}
                    onChange={(e) =>
                      setForm({ singingLanguage: e.target.value || null })
                    }
                    maxLength={40}
                  />
                  <span className="hint">{t(form.instrumentalMode ? "form.language.instrumental" : "form.language.hint")}</span>
                </label>
                <label className="form-field">
                  {t("form.tempo")}
                  <input
                    type="number"
                    min={40}
                    max={220}
                    placeholder={t("form.tempo.placeholder")}
                    value={form.tempoBpm ?? ""}
                    onChange={(e) =>
                      setForm({
                        tempoBpm: e.target.value
                          ? Number(e.target.value)
                          : null,
                      })
                    }
                  />
                </label>
              </div>
              <span className="hint">{t("form.tempo.hint")}</span>
              <div className="duration-control">
                <div className="duration-heading">
                  <label htmlFor="target-duration">{t("form.duration")}</label>
                  <output
                    htmlFor="target-duration"
                    className="duration-value"
                  >
                    {formatDurationLabel(form.targetDurationSec)}
                  </output>
                </div>
                <input
                  id="target-duration"
                  ref={durationFieldRef}
                  type="range"
                  className="duration-slider"
                  min={DURATION_SEC_MIN}
                  max={DURATION_SEC_MAX}
                  step={DURATION_SEC_STEP}
                  value={form.targetDurationSec}
                  onChange={(e) =>
                    setForm({
                      targetDurationSec: snapDurationSec(
                        Number(e.target.value),
                      ),
                    })
                  }
                  aria-invalid={showFormErrors && Boolean(formFieldErrors.duration) ? true : undefined}
                  aria-describedby={showFormErrors && formFieldErrors.duration ? "create-duration-error" : undefined}
                />
                <div className="duration-range" aria-hidden="true">
                  <span>{formatDurationLabel(DURATION_SEC_MIN)}</span>
                  <span>{formatDurationLabel(DURATION_SEC_MAX)}</span>
                </div>
                {showFormErrors && formFieldErrors.duration && (
                  <p id="create-duration-error" className="hint error">
                    {formFieldErrors.duration}
                  </p>
                )}
                <p className="hint">
                  {t(
                    form.instrumentalMode
                      ? "form.duration.instrumentalHint"
                      : form.preferFullLyrics
                      ? "form.duration.hint"
                      : "form.duration.strictActiveHint",
                  )}
                </p>
                {!form.instrumentalMode && <fieldset className="duration-policy">
                  <legend className="sr-only">
                    {t("form.duration.policy")}
                  </legend>
                  <label className="duration-choice">
                    <input
                      type="radio"
                      name="duration-policy"
                      checked={form.preferFullLyrics}
                      onChange={() => setForm({ preferFullLyrics: true })}
                    />
                    <span>
                      <strong>{t("form.duration.preferLyrics")}</strong>
                      <small>{t("form.duration.preferLyricsHint")}</small>
                    </span>
                  </label>
                  <label className="duration-choice">
                    <input
                      type="radio"
                      name="duration-policy"
                      checked={!form.preferFullLyrics}
                      onChange={() =>
                        setForm({ preferFullLyrics: false })
                      }
                    />
                    <span>
                      <strong>{t("form.duration.strict")}</strong>
                      <small>{t("form.duration.strictHint")}</small>
                    </span>
                  </label>
                </fieldset>}
              </div>
            </fieldset>
          </section>
        )}

        {visibleAdvancedSettingsPage === "plan" && showScoreSettings && (
          <section className="form-parameter-page">
            <p className="hint">
              {t(
                form.cot === "off"
                  ? "form.plan.offHint"
                  : form.cot === "melody"
                    ? "form.plan.melodyHint"
                    : "form.plan.fullHint",
              )}
            </p>
            <label className="form-field">
              {t("form.plan")}
              <select
                value={form.cot}
                onChange={(e) => setForm({ cot: e.target.value })}
              >
                <option value="full">{t("form.plan.full")}</option>
                <option value="melody">{t("form.plan.melody")}</option>
                <option value="off">{t("form.plan.off")}</option>
              </select>
            </label>
          </section>
        )}

        {visibleAdvancedSettingsPage === "key" && (
          <section className="form-parameter-page">
            <label className="form-field">
              {t("form.key")}
              <div className="row">
                <select
                  value={form.key?.tonic ?? ""}
                  onChange={(e) => {
                    const tonic = e.target.value;
                    if (!tonic) setForm({ key: null });
                    else
                      setForm({
                        key: {
                          tonic,
                          mode: form.key?.mode ?? "major",
                        },
                      });
                  }}
                >
                  <option value="">{t("form.automatic")}</option>
                  {TONICS.map((tonic) => (
                    <option key={tonic} value={tonic}>
                      {TONIC_LABELS[tonic]}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={t("form.key.mode")}
                  value={form.key?.mode ?? "major"}
                  disabled={!form.key}
                  onChange={(e) =>
                    form.key &&
                    setForm({
                      key: { ...form.key, mode: e.target.value },
                    })
                  }
                >
                  <option value="major">{t("form.key.major")}</option>
                  <option value="minor">{t("form.key.minor")}</option>
                </select>
              </div>
            </label>
          </section>
        )}

        {visibleAdvancedSettingsPage === "meter" && (
          <section className="form-parameter-page">
            <label className="form-field">
              {t("form.meter")}
              <select
                value={
                  form.meter
                    ? `${form.meter.numerator}/${form.meter.denominator}`
                    : ""
                }
                onChange={(e) => {
                  const v = e.target.value;
                  if (!v) setForm({ meter: null });
                  else {
                    const [n, d] = v.split("/").map(Number);
                    setForm({
                      meter: { numerator: n, denominator: d },
                    });
                  }
                }}
              >
                {METERS.map((m) => (
                  <option key={m || "none"} value={m}>
                    {m || t("form.automatic")}
                  </option>
                ))}
              </select>
            </label>
          </section>
        )}

        {visibleAdvancedSettingsPage === "seed" && (
          <section className="form-parameter-page">
            <label className="form-field">
              {t("form.seed")}
              <input
                type="number"
                min={0}
                max={4294967295}
                placeholder={t("form.seed.placeholder")}
                value={form.seed ?? ""}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  if (!raw) {
                    setForm({ seed: null });
                    return;
                  }
                  const n = Number(raw);
                  if (!Number.isFinite(n) || n < 0) {
                    setForm({ seed: null });
                    return;
                  }
                  setForm({
                    seed: Math.min(Math.trunc(n), 4294967295),
                  });
                }}
              />
            </label>
          </section>
        )}

        {visibleAdvancedSettingsPage !== null && (
          <div className="song-actions">
            <div className="btn-row song-actions-primary">
              <button
                type="button"
                className="btn primary"
                disabled={busy || Boolean(scoreGate.error)}
                onClick={requestGeneration}
              >
                {t("generate.button")}
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function FormParameterCard({
  title,
  description,
  value,
  onClick,
}: {
  title: string;
  description: string;
  value: string;
  onClick: () => void;
}) {
  return (
    <button type="button" className="form-parameter-card" onClick={onClick}>
      <strong>{title}</strong>
      <span className="form-parameter-description">{description}</span>
      <span className="form-parameter-value">{value}</span>
      <span className="form-parameter-open">{t("settings.openPage")}</span>
    </button>
  );
}
