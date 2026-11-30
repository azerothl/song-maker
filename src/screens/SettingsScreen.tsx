import { useCallback, useEffect, useState } from "react";
import { AceStepModelSettings } from "../components/AceStepModelSettings";
import { HouseModelSettings } from "../components/HouseModelSettings";
import { Yue2PackSettings } from "../components/Yue2PackSettings";
import { LoraTrainingPanel } from "../components/LoraTrainingPanel";
import { Phase3SettingsPanel } from "../components/Phase3SettingsPanel";
import { Phase4SettingsPanel } from "../components/Phase4SettingsPanel";
import { Vst3SpikePanel } from "../components/Vst3SpikePanel";
import { ProjectSyncPanel } from "../components/ProjectSyncPanel";
import { api } from "../lib/api";
import {
  loraTrainStatusLabelKey,
  resolveLoraTrainRuntimeStatus,
  type LoraTrainRuntimeStatus,
} from "../lib/loraTrainStatus";
import {
  isTauriRuntime,
  readAppVersion,
  runtimeApi,
  type LoraTrainerProbe,
} from "../lib/runtimeHost";
import { CommercialEnginesPanel } from "../components/CommercialEnginesPanel";
import { HobbyEnginesPanel } from "../components/HobbyEnginesPanel";
import { useAppStore } from "../store/appStore";
import { profileLocale, setAppLocale, t, type AppLocale } from "../ui/i18n";
import { APP_THEMES, getAppTheme, setAppTheme } from "../ui/theme";

type SettingsPage =
  | "home"
  | "model"
  | "separation"
  | "lora"
  | "loraTrain"
  | "remote"
  | "host"
  | "sync"
  | "system"
  | "engines";

export function SettingsScreen() {
  const settings = useAppStore((s) => s.settings);
  const profilesState = useAppStore((s) => s.profilesState);
  const activeProfile = profilesState?.profiles.find((p) => p.isActive);
  const health = useAppStore((s) => s.health);
  const refreshSettings = useAppStore((s) => s.refreshSettings);
  const refreshHealth = useAppStore((s) => s.refreshHealth);
  const setScreen = useAppStore((s) => s.setScreen);
  const setError = useAppStore((s) => s.setError);
  const captureSettingsPage = (): SettingsPage | null => {
    if (!import.meta.env.VITE_CAPTURE) return null;
    const hash = globalThis.location?.hash?.toLowerCase() ?? "";
    if (hash.includes("engines") || hash.includes("moteurs")) return "engines";
    return null;
  };
  const [page, setPage] = useState<SettingsPage>(captureSettingsPage() ?? useAppStore.getState().settingsInitialPage);
  const [theme, setTheme] = useState(getAppTheme);
  const [loraProbe, setLoraProbe] = useState<LoraTrainerProbe | null>(null);
  const [loraProbing, setLoraProbing] = useState(true);
  const [loraPanelStatus, setLoraPanelStatus] =
    useState<LoraTrainRuntimeStatus | null>(null);
  const [appVersion, setAppVersion] = useState<string | null>(null);

  const refreshLoraProbe = useCallback(async () => {
    if (!isTauriRuntime()) {
      setLoraProbe(null);
      setLoraProbing(false);
      return;
    }
    setLoraProbing(true);
    try {
      const probe = await runtimeApi.loraTrainProbe();
      setLoraProbe(probe);
    } catch {
      setLoraProbe(null);
    } finally {
      setLoraProbing(false);
    }
  }, []);

  useEffect(() => {
    void refreshSettings();
    void refreshHealth();
    void readAppVersion().then(setAppVersion);
  }, [refreshSettings, refreshHealth]);

  useEffect(() => {
    if (page === "home" || page === "loraTrain") {
      void refreshLoraProbe();
    }
  }, [page, refreshLoraProbe]);

  if (!settings) return <p>…</p>;

  const probeStatus = resolveLoraTrainRuntimeStatus({
    probing: loraProbing,
    hostAvailable: isTauriRuntime(),
    probe: loraProbe,
  });
  // Prefer live probe for host/runner absence; keep panel session status otherwise.
  const loraCardStatus =
    probeStatus === "probing" ||
    probeStatus === "host_required" ||
    probeStatus === "runner_absent" ||
    probeStatus === "python_missing"
      ? probeStatus
      : (loraPanelStatus ?? probeStatus);
  const loraCardValue = t(loraTrainStatusLabelKey(loraCardStatus));

  const pageTitle: Record<Exclude<SettingsPage, "home">, string> = {
    model: t("settings.model.title"),
    separation: t("settings.separation.title"),
    lora: t("settings.lora.title"),
    loraTrain: t("loraTrain.title"),
    remote: t("settings.remote.title"),
    host: t("settings.host.title"),
    sync: t("phase4.sync.title"),
    system: t("settings.system.title"),
    engines: t("profiles.engines.title"),
  };
  const separatorSummaryKey =
    settings.stemSeparator === "htdemucs_6s"
      ? "settings.separator.summary.htdemucs_6s"
      : settings.stemSeparator === "bs_roformer"
        ? "settings.separator.summary.bs_roformer"
        : settings.stemSeparator === "mel_band_roformer"
          ? "settings.separator.summary.mel_band_roformer"
          : "settings.separator.summary.htdemucs";
  const separatorName = t(separatorSummaryKey);

  return (
    <div className="panel settings">
      <header className="settings-page-header">
        {page !== "home" && (
          <button
            type="button"
            className="btn ghost settings-back"
            onClick={() => setPage("home")}
          >
            {t("settings.back")}
          </button>
        )}
        <h1>{page === "home" ? t("settings.title") : pageTitle[page]}</h1>
        {page === "home" && (
          <p className="hint">{t("settings.home.hint")}</p>
        )}
      </header>

      {page === "home" && (
        <>
          <nav className="settings-card-grid" aria-label={t("settings.title")}>
            <details className="settings-appearance">
              <summary className="settings-card">
                <SettingsRowContent
                  title={t("settings.appearance.title")}
                  description={t("settings.appearance.description")}
                  value={t(`settings.theme.${theme}`)}
                />
              </summary>
              <fieldset className="settings-theme-group">
                <legend className="sr-only">{t("settings.appearance.theme")}</legend>
                <div className="settings-theme-options">
                  {APP_THEMES.map((option) => (
                    <label key={option} className="settings-theme-option">
                      <input
                        type="radio"
                        name="app-theme"
                        value={option}
                        checked={theme === option}
                        onChange={() => {
                          setAppTheme(option);
                          setTheme(option);
                        }}
                      />
                      <span className="settings-theme-swatch" data-theme={option} aria-hidden="true">
                        <span />
                      </span>
                      <span>{t(`settings.theme.${option}`)}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </details>
            <SettingsCard
              title={pageTitle.model}
              description={t("settings.card.model")}
              value={
                health == null
                  ? `${t("settings.model.current")} · ${settings.modelPack.toUpperCase()}`
                  : health.localYue2Enabled && health.modelsOk
                    ? `${t("settings.model.current")} · ${settings.modelPack.toUpperCase()}`
                    : t("settings.model.missing")
              }
              onClick={() => setPage("model")}
            />
            <SettingsCard
              title={pageTitle.separation}
              description={t("settings.card.separation")}
              value={separatorName}
              onClick={() => setPage("separation")}
            />
            {activeProfile?.kind === "commercial" ? (
              <SettingsCard
                title={pageTitle.engines}
                description={t("profiles.engines.graySection")}
                value={t("profiles.engines.commercialBadge")}
                onClick={() => setPage("engines")}
              />
            ) : (
              <SettingsCard
                title={t("profiles.engines.hobbyTitle")}
                description={t("profiles.engines.hobbyIntro")}
                value={t("profiles.onboarding.type.hobby")}
                onClick={() => setPage("engines")}
              />
            )}
            <SettingsCard
              title={pageTitle.lora}
              description={t("settings.card.lora")}
              value={settings.ccByNcAccepted ? t("settings.card.loraReady") : t("settings.card.optional")}
              onClick={() => setPage("lora")}
            />
            <SettingsCard
              title={pageTitle.system}
              description={t("settings.card.system")}
              value={health?.gpuName ?? t("nav.gpuAbsent")}
              onClick={() => setPage("system")}
            />
          </nav>
          <details className="advanced-details">
            <summary>{t("settings.advanced")}</summary>
            <nav className="settings-card-grid" aria-label={t("settings.advanced")}>
            <SettingsCard
              title={t("settings.card.loraTrainTitle")}
              description={t("settings.card.loraTrain")}
              value={loraCardValue}
              onClick={() => setPage("loraTrain")}
            />
            <SettingsCard
              title={pageTitle.remote}
              description={t("settings.card.remote")}
              value={t("settings.card.offByDefault")}
              onClick={() => setPage("remote")}
            />
            <SettingsCard
              title={pageTitle.sync}
              description={t("settings.card.sync")}
              value={t("settings.card.offByDefault")}
              onClick={() => setPage("sync")}
            />
            <SettingsCard
              title={pageTitle.host}
              description={t("settings.card.host")}
              value={t("settings.card.optional")}
              onClick={() => setPage("host")}
            />

          </nav>
          </details>
          <button
            type="button"
            className="btn ghost settings-licenses-link"
            onClick={() => setScreen("licenses")}
          >
            {t("settings.licenses")}
          </button>
        </>
      )}

      {page === "model" && (
        <section className="settings-detail-page">
          <Yue2PackSettings />
          <AceStepModelSettings />
          <HouseModelSettings />
        </section>
      )}

      {page === "separation" && <Phase3SettingsPanel view="separation" />}
      {page === "engines" &&
        (activeProfile?.kind === "commercial" ? (
          <CommercialEnginesPanel />
        ) : (
          <HobbyEnginesPanel />
        ))}
      {page === "lora" && (
        <div className="settings-lora-pages">
          <Phase4SettingsPanel view="lora" />
        </div>
      )}
      {page === "loraTrain" && (
        <div className="settings-detail-page">
          <LoraTrainingPanel
            probe={loraProbe}
            probing={loraProbing}
            onRuntimeStatusChange={setLoraPanelStatus}
          />
        </div>
      )}
      {page === "remote" && <Phase4SettingsPanel view="remote" />}
      {page === "sync" && (
        <div className="settings-detail-page">
          <ProjectSyncPanel />
        </div>
      )}
      {page === "host" && (
        <>
          <Phase4SettingsPanel view="host" />
          <Vst3SpikePanel />
        </>
      )}
      {page === "system" && (
        <section className="settings-detail-page settings-system-page">
          <p className="settings-intro">{t("settings.system.description")}</p>
          <section>
            <h2>{t("settings.language")}</h2>
            <p className="hint">{t("settings.language.hint")}</p>
            <div
              className="settings-language-seg"
              role="radiogroup"
              aria-label={t("settings.language.group")}
            >
              {(["fr", "en"] as const).map((locale) => (
                <label key={locale} className="settings-language-option">
                  <input
                    type="radio"
                    name="app-locale"
                    value={locale}
                    checked={profileLocale() === locale}
                    onChange={() => setAppLocale(locale as AppLocale)}
                  />
                  {t(
                    locale === "fr"
                      ? "settings.language.fr"
                      : "settings.language.en",
                  )}
                </label>
              ))}
            </div>
          </section>
          <section>
            <h2>{t("settings.appVersion")}</h2>
            <p className="mono">{appVersion ?? t("settings.appVersionUnknown")}</p>
          </section>
          <section>
            <h2>{t("settings.health")}</h2>
            <p>{health?.message ?? "—"}</p>
            <p>
              {t("settings.gpu", {
                name: health?.gpuName ?? t("nav.gpuAbsent"),
              })}
              {health?.driverVersion ? ` · driver ${health.driverVersion}` : ""}
            </p>
          </section>
          <section>
            <h2>{t("settings.binary")}</h2>
            <dl className="kv">
              <dt>Tag</dt><dd>{settings.binaryTag}</dd>
              <dt>Archive</dt><dd>{settings.binaryArchive}</dd>
              <dt>SHA-256</dt><dd className="mono">{settings.binarySha256}</dd>
            </dl>
          </section>
          <section>
            <h2>{t("settings.projectsDir")}</h2>
            <p className="mono">{settings.projectsDir}</p>
          </section>
          <section>
            <h2>{t("settings.outputDevice")}</h2>
            <p>{settings.outputDevice ?? t("settings.systemDefault")}</p>
          </section>
          <section>
            <h2>{t("settings.audioLatency")}</h2>
            <p className="hint">{t("settings.audioLatency.hint")}</p>
            <label className="clip-field">
              <span>{t("settings.audioLatency.ms")}</span>
              <input
                type="number"
                min={0}
                max={200}
                step={1}
                value={settings.audioLatencyMs ?? 20}
                onChange={(e) => {
                  const audioLatencyMs = Math.max(
                    0,
                    Math.min(200, Math.round(Number(e.target.value))),
                  );
                  void api
                    .updateSettings({ ...settings, audioLatencyMs })
                    .then(() => refreshSettings())
                    .catch((err) => setError(String(err)));
                }}
              />
            </label>
          </section>
        </section>
      )}
    </div>
  );
}

function SettingsCard({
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
    <button type="button" className="settings-card" onClick={onClick}>
      <SettingsRowContent title={title} description={description} value={value} />
    </button>
  );
}

function SettingsRowContent({ title, description, value }: {
  title: string;
  description: string;
  value: string;
}) {
  return (
    <>
      <span className="settings-card-copy">
        <strong>{title}</strong>
        <span className="settings-card-description">{description}</span>
      </span>
      <span className="settings-card-value">{value}</span>
      <svg className="settings-card-chevron" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path d="m8 5 5 5-5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </>
  );
}

export function LicensesScreen() {
  return (
    <div className="panel">
      <header className="panel-header">
        <h1>{t("licenses.title")}</h1>
      </header>
      <ul className="licenses">
        <li>{t("licenses.audiocpp")}</li>
        <li>{t("licenses.midiInstrument")}</li>
        <li>{t("licenses.yue2")}</li>
        <li>{t("licenses.loraOptional")}</li>
        <li>{t("licenses.sheetsage")}</li>
        <li>{t("licenses.basicPitch")}</li>
        <li>{t("licenses.loraTrain")}</li>
        <li>
          {t("licenses.creditLabel")} : <strong>{t("licenses.credit")}</strong>
        </li>
      </ul>
      <p className="hint">{t("licenses.noMonetizationBadge")}</p>
    </div>
  );
}
