import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { t } from "../ui/i18n";

export function BanditSetup() {
  const [check, setCheck] = useState(0);
  const [status, setStatus] = useState<{ ready: boolean; cacheDir: string }>();
  useEffect(() => {
    let active = true;
    void api.banditStatus().then((next) => {
      if (active) setStatus(next);
    }, () => {
      if (active) setStatus({ ready: false, cacheDir: "" });
    });
    return () => { active = false; };
  }, [check]);

  if (!status || status.ready) return null;
  const cache = status.cacheDir.replace(/'/g, "''");
  return (
    <details className="bandit-setup">
      <summary>{t("bandit.setup")}</summary>
      <p className="hint">{t("bandit.setupHint")}</p>
      <code>{`.\\scripts\\install-bandit-v2.ps1 -CacheDir '${cache || t("bandit.cacheDir")}'`}</code>
      <button type="button" className="btn" onClick={() => setCheck((value) => value + 1)}>{t("bandit.checkSetup")}</button>
    </details>
  );
}
