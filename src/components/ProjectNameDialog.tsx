import { useLayoutEffect, useId, useRef, useState } from "react";
import { t } from "../ui/i18n";
import type { ProjectDestination } from "../store/appStore";

type Props = {
  currentTitle?: string;
  destination: ProjectDestination;
  onSave: (title: string, destination: ProjectDestination) => Promise<void>;
  onCancel: () => void;
};

// Match validate_title in src-tauri/src/form.rs, including Unicode character counts.
function validateTitle(title: string) {
  if (!title) return t("projects.nameRequired");
  if ([...title].length > 120) return t("projects.nameTooLong");
  if (title.endsWith(".")) return t("projects.namePeriod");
  const invalid = title.match(/[\\/:*?"<>|]/);
  return invalid ? t("projects.nameCharacter", { character: invalid[0] }) : null;
}

export function ProjectNameDialog({ currentTitle, destination, onSave, onCancel }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const errorId = useId();
  const [name, setName] = useState(currentTitle ?? "");
  const [workspace, setWorkspace] = useState(destination);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rename = currentTitle !== undefined;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    input.current?.select();
    return () => element.close();
  }, []);

  async function submit() {
    if (busy) return;
    const title = name.trim();
    const problem = validateTitle(title);
    if (problem) {
      setError(problem);
      input.current?.focus();
      return;
    }
    if (title === currentTitle) return onCancel();
    setBusy(true);
    try {
      await onSave(title, workspace);
    } catch (reason) {
      setError(String(reason));
      setBusy(false);
      input.current?.focus();
    }
  }

  return (
    <dialog
      className="project-name-dialog"
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <h2 id={titleId}>{t(rename ? "projects.rename" : "projects.new")}</h2>
        <label>
          {t("projects.newNamePrompt")}
          <input
            ref={input}
            type="text"
            value={name}
            readOnly={busy}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            onChange={(event) => { setName(event.target.value); setError(null); }}
          />
        </label>
        {error && <p id={errorId} role="alert">{error}</p>}
        {!rename && (
          <fieldset disabled={busy}>
            <legend>{t("projects.startWith")}</legend>
            {(["studio", "create"] as const).map((value) => (
              <label key={value}>
                <input
                  name="workspace"
                  type="radio"
                  checked={workspace === value}
                  onChange={() => setWorkspace(value)}
                />
                {t(value === "studio" ? "projects.startStudio" : "projects.startCreate")}
              </label>
            ))}
          </fieldset>
        )}
        <div className="project-dialog-actions">
          <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>
            {t("dialog.cancel")}
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            {t(rename ? "library.rename" : "projects.create")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
