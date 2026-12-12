import { buildCommercialProfileCreationConfirm } from "@song-maker/stem-providers";
import { useEffect, useMemo, useRef, useState } from "react";
import { ProfileCommercialCreateConfirmDialog } from "../components/ProfileCommercialCreateConfirmDialog";
import { ProfileCommercialTypeOption } from "../components/ProfileCommercialTypeOption";
import { ProfileRenameDialog } from "../components/ProfileRenameDialog";
import { api } from "../lib/api";
import { resolveCommercialCreationState } from "../lib/profileCommercialCreation";
import type { ProfileKind, ProfileSummary } from "../lib/profilesTypes";
import { setupComplete, profileHome } from "../lib/firstLaunch";
import { formatProfileContractCount } from "../lib/profileContractCount";
import { formatProfileProjectCount } from "../lib/profileProjectCount";
import { formatProfileRenameInvokeError } from "../lib/profileRenameErrors";
import { PROFILE_NAME_MAX_LENGTH } from "../lib/profileRenameValidation";
import { profileSwitchBlockReason } from "../lib/profileSwitchBlock";
import { useAppStore } from "../store/appStore";
import { t } from "../ui/i18n";
import "./ProfileOnboardingScreen.css";

function profileCardMeta(p: ProfileSummary): string {
  const kind =
    p.kind === "commercial"
      ? t("profiles.onboarding.type.commercial")
      : t("profiles.onboarding.type.hobby");
  const projects = formatProfileProjectCount(p.projectCount);
  const contracts = formatProfileContractCount(p.acceptedContractCount);
  return `${kind} · ${projects} · ${contracts}`;
}

export function ProfileOnboardingScreen() {
  const health = useAppStore((s) => s.health);
  const job = useAppStore((s) => s.job);
  const profileOperationBusy = useAppStore((s) => s.profileOperationBusy);
  const profilesState = useAppStore((s) => s.profilesState);
  const refreshProfiles = useAppStore((s) => s.refreshProfiles);
  const refreshSettings = useAppStore((s) => s.refreshSettings);
  const setScreen = useAppStore((s) => s.setScreen);
  const setError = useAppStore((s) => s.setError);

  const [name, setName] = useState("");
  const [nameError, setNameError] = useState(false);
  const [type, setType] = useState<ProfileKind>("hobby");
  const [busy, setBusy] = useState(false);
  const [commercialConfirmOpen, setCommercialConfirmOpen] = useState(false);
  const [renaming, setRenaming] = useState<ProfileSummary | null>(null);
  const renameTriggerRef = useRef<HTMLButtonElement | null>(null);
  const profileNameInputRef = useRef<HTMLInputElement | null>(null);

  const commercialState = resolveCommercialCreationState();
  const commercialCreateConfirm = useMemo(
    () => buildCommercialProfileCreationConfirm(),
    [],
  );
  const maxProfiles = profilesState?.maxProfiles ?? 6;
  const profiles = profilesState?.profiles ?? [];
  const firstProfile = profiles.length === 0;
  const canCreateMore = profiles.length < maxProfiles;
  const switchBlock = profileSwitchBlockReason(job, profileOperationBusy);
  const switchBlockMessage =
    switchBlock.blocked && switchBlock.kind === "generation"
      ? t("profiles.switch.blocked.generation")
      : switchBlock.blocked && switchBlock.kind === "separation"
        ? t("profiles.switch.blocked.separation")
        : switchBlock.blocked && switchBlock.kind === "export"
          ? t("profiles.switch.blocked.export")
          : null;

  useEffect(() => {
    void refreshProfiles();
  }, [refreshProfiles]);

  const openProfile = async (id: string) => {
    if (switchBlock.blocked) return;
    setBusy(true);
    try {
      await api.activateProfile(id);
      await refreshProfiles();
      await refreshSettings();
      setScreen(setupComplete(health) ? profileHome(useAppStore.getState().profilesState) : "splash");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const renameProfile = (p: ProfileSummary) => {
    setRenaming(p);
  };

  const submitRename = (nextName: string) => {
    const target = renaming;
    if (!target) return;
    setRenaming(null);
    void api
      .renameProfile(target.id, nextName)
      .then(() => refreshProfiles())
      .catch((e) => setError(formatProfileRenameInvokeError(e)));
  };

  const performCreate = async () => {
    if (switchBlock.blocked) return;
    const trimmed = name.trim();
    setBusy(true);
    try {
      const created = await api.createProfile(trimmed, type);
      await api.activateProfile(created.id);
      await refreshProfiles();
      await refreshSettings();
      setScreen(setupComplete(health) ? profileHome(useAppStore.getState().profilesState) : "splash");
    } catch (e) {
      setError(formatProfileRenameInvokeError(e));
    } finally {
      setBusy(false);
      setCommercialConfirmOpen(false);
    }
  };

  const createProfile = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setNameError(true);
      profileNameInputRef.current?.focus();
      return;
    }
    setNameError(false);
    if (type === "commercial" && !commercialState.activatable) {
      return;
    }
    if (type === "commercial" && commercialCreateConfirm) {
      setCommercialConfirmOpen(true);
      return;
    }
    void performCreate();
  };

  const createDisabled =
    busy ||
    switchBlock.blocked ||
    !canCreateMore ||
    (type === "commercial" && !commercialState.activatable);

  return (
    <div className={`profile-onboarding${firstProfile ? " first-profile" : ""}`} data-testid="profile-onboarding-screen">
      <header className="profile-onboarding-header">
        <p className="profile-kicker">{firstProfile ? "Song Maker" : t("profiles.onboarding.yours")}</p>
        <h1 id="profile-page-title">{t(firstProfile ? "profiles.onboarding.firstTitle" : "profiles.onboarding.title")}</h1>
        <p className="profile-onboarding-sub">{t(firstProfile ? "profiles.onboarding.firstSubtitle" : "profiles.onboarding.subtitle")}</p>
        {switchBlockMessage ? (
          <div
            className="profile-switch-block-alert"
            role="alert"
            data-testid="profile-onboarding-switch-block"
          >
            {switchBlockMessage}
          </div>
        ) : null}
      </header>
      <div className="profile-onboarding-grid">
        <section hidden={firstProfile} className="profile-onboarding-list" aria-labelledby="profile-list-title">
          <h2 id="profile-list-title" className="profile-section-kicker">
            {t("profiles.onboarding.yours")} ({profiles.length} {t("profiles.onboarding.ofMax")}{" "}
            {maxProfiles})
          </h2>
          <ul className="profile-cards">
            {profiles.map((p: ProfileSummary) => (
              <li
                key={p.id}
                className={`profile-card${p.isLastUsed ? " is-last-used" : ""}`}
                data-testid={`profile-card-${p.id}`}
              >
                <div className="profile-card-head">
                  <span className={`profile-selector-icon ${p.kind}`} aria-hidden="true">
                    {p.kind === "commercial" ? "💼" : "🏠"}
                  </span>
                  <div>
                    <strong>{p.name}</strong>
                    {p.isLastUsed ? (
                      <span className="profile-last-used">
                        ✓ {t("profiles.onboarding.lastUsed")}
                      </span>
                    ) : null}
                    <p className="profile-card-meta">{profileCardMeta(p)}</p>
                  </div>
                </div>
                <div className="profile-card-actions">
                  <button
                    type="button"
                    className="btn ghost profile-focusable profile-card-edit"
                    aria-label={t("profiles.onboarding.rename")}
                    data-testid={`profile-rename-${p.id}`}
                    disabled={busy}
                    onClick={(e) => {
                      renameTriggerRef.current = e.currentTarget;
                      renameProfile(p);
                    }}
                  >
                    ✎
                  </button>
                  <button
                    type="button"
                    className={`btn profile-focusable${p.isLastUsed ? " primary" : ""}`}
                    disabled={busy || switchBlock.blocked}
                    data-testid={`profile-open-${p.id}`}
                    onClick={() => void openProfile(p.id)}
                  >
                    {t("profiles.onboarding.open")} →
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!createDisabled) createProfile();
          }}
          className={`profile-onboarding-create${!canCreateMore ? " is-limit" : ""}`}
          aria-labelledby={firstProfile ? "profile-page-title" : "profile-create-title"}
        >
          <h2 hidden={firstProfile} id="profile-create-title" className="profile-section-kicker">
            {t("profiles.onboarding.new")} ({profiles.length} {t("profiles.onboarding.ofMax")}{" "}
            {maxProfiles})
          </h2>
          {!canCreateMore ? (
            <div
              className="profile-limit-alert"
              role="alert"
              data-testid="profile-limit-alert"
            >
              ⚠ {t("profiles.onboarding.limitReached")}
            </div>
          ) : null}
          <label className="profile-field">
            <span>{t("profiles.onboarding.name")}</span>
            <input
              ref={profileNameInputRef}
              autoFocus={firstProfile}
              className="profile-focusable"
              type="text"
              value={name}
              maxLength={PROFILE_NAME_MAX_LENGTH}
              aria-invalid={nameError || undefined}
              aria-describedby={nameError ? "profile-create-name-error" : undefined}
              disabled={!canCreateMore}
              onChange={(e) => {
                setName(e.target.value);
                if (e.target.value.trim()) setNameError(false);
              }}
              placeholder={t("profiles.onboarding.name.placeholder")}
              data-testid="profile-create-name"
            />
          </label>
          {nameError && (
            <p
              id="profile-create-name-error"
              className="profile-field-error"
              role="alert"
              data-testid="profile-create-name-error"
            >
              {t("profiles.onboarding.nameRequired")}
            </p>
          )}
          <fieldset className="profile-type-radios">
            <legend className="profile-section-kicker">
              {t("profiles.onboarding.typeLabel")}
            </legend>
            <label
              className={`profile-type-card hobby${type === "hobby" ? " is-selected" : ""}`}
              data-testid="profile-type-hobby"
            >
              <input
                className="profile-type-radio"
                type="radio"
                name="profile-kind"
                value="hobby"
                checked={type === "hobby"}
                onChange={() => setType("hobby")}
              />
              <span className="profile-type-label">{t("profiles.onboarding.type.hobby")}</span>
              <span className="profile-type-hint">{t("profiles.onboarding.type.hobby.hint")}</span>
            </label>
            <ProfileCommercialTypeOption
              state={commercialState}
              selected={type === "commercial"}
              name={t("profiles.onboarding.type.commercial")}
              onSelect={() => {
                if (commercialState.activatable) setType("commercial");
              }}
            />
          </fieldset>
          <div className="profile-create-actions">
            <button
              type="submit"
              className="btn primary profile-focusable"
              disabled={createDisabled}
              data-testid="profile-create-submit"
            >
              {t("profiles.onboarding.create")}
            </button>
            {!canCreateMore ? (
              <p className="profile-limit-hint" data-testid="profile-limit-hint">
                {t("profiles.onboarding.limitHint")}
              </p>
            ) : null}
          </div>
        </form>
      </div>
      {commercialCreateConfirm ? (
        <ProfileCommercialCreateConfirmDialog
          open={commercialConfirmOpen}
          confirm={commercialCreateConfirm}
          onConfirm={() => void performCreate()}
          onCancel={() => setCommercialConfirmOpen(false)}
        />
      ) : null}
      <ProfileRenameDialog
        open={renaming !== null}
        currentName={renaming?.name ?? ""}
        typeLabel={
          renaming?.kind === "commercial"
            ? t("profiles.onboarding.type.commercial")
            : t("profiles.onboarding.type.hobby")
        }
        existingNames={profiles.map((p) => p.name)}
        returnFocusRef={renameTriggerRef}
        onConfirm={submitRename}
        onCancel={() => setRenaming(null)}
      />
    </div>
  );
}
