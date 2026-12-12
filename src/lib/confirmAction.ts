import { t } from "../ui/i18n";

// Tauri's dialog plugin overrides window.confirm with an async function. A Promise
// is truthy even when the command fails. Only an explicit button click may approve.
function ask(message: string, accept?: string, alternative?: string): Promise<string> {
  const dialog = document.createElement("dialog");
  dialog.className = "app-question";
  dialog.setAttribute("role", "alertdialog");
  dialog.setAttribute("aria-label", message);
  const text = document.createElement("p");
  text.textContent = message;
  const actions = document.createElement("div");
  actions.className = "project-dialog-actions";
  dialog.append(text, actions);

  function button(label: string, result: string) {
    const control = document.createElement("button");
    control.type = "button";
    control.className = result === "accept" ? "btn primary" : "btn ghost";
    control.textContent = label;
    control.onclick = () => dialog.close(result);
    actions.append(control);
    return control;
  }

  button(accept ? t("dialog.cancel") : t("dialog.close"), "cancel").autofocus = true;
  if (alternative) button(alternative, "alternative");
  if (accept) button(accept, "accept");
  return new Promise((resolve) => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue);
    };
    (document.querySelector("main") ?? document.body).append(dialog);
    try {
      dialog.showModal();
    } catch {
      dialog.remove();
      resolve("cancel");
    }
  });
}

export async function confirmAction(message: string, accept = t("dialog.confirm")) {
  return (await ask(message, accept)) === "accept";
}

export async function showMessage(message: string) {
  await ask(message);
}

export async function chooseSyncVersion(path: string) {
  const choice = await ask(
    t("dialog.syncConflict", { path }),
    t("dialog.keepLocal"),
    t("dialog.keepRemote"),
  );
  if (choice === "accept") return "keep-local" as const;
  if (choice === "alternative") return "keep-remote" as const;
  throw new Error(t("dialog.syncCancelled"));
}
