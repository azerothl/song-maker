import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { MixTrack, Vst3RealtimePlaybackStatus } from "../../lib/types";
import { t } from "../../ui/i18n";

export function StudioAudioDiagnostics({ tracks }: { tracks: MixTrack[] }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<Vst3RealtimePlaybackStatus | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await api.vst3RealtimeStatus();
        if (active) {
          setStatus(next);
          setError(false);
        }
      } catch {
        if (active) setError(true);
      }
      if (active) timer = setTimeout(() => void read(), 500);
    }
    void api.vst3RealtimeDiagnostics(true).then(read, () => { if (active) setError(true); });
    return () => {
      active = false;
      clearTimeout(timer);
      void api.vst3RealtimeDiagnostics(false).catch(() => undefined);
    };
  }, [open]);
  const stats = status?.diagnostics;
  const duration = (frames: number) => status && frames
    ? `${frames} · ${(frames * 1000 / status.sampleRate).toFixed(2)} ms` : "—";
  const load = (value: number) => stats?.measuredBlocks ? `${(value / 10).toFixed(1)} %` : "—";
  return <details className="studio-audio-diagnostics" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t("production.diagnostics.title")}</summary>
    {open && (error ? <p>{t("production.diagnostics.unavailable")}</p> : stats && status ? <>
      <dl>
        <dt>{t("production.diagnostics.sampleRate")}</dt><dd>{status.sampleRate} Hz</dd>
        <dt>{t("production.diagnostics.callback")}</dt><dd>{duration(stats.callbackFrames)}</dd>
        <dt>{t("production.diagnostics.block")}</dt><dd>{duration(stats.blockFrames)}</dd>
        <dt>{t("production.diagnostics.average")}</dt><dd>{load(stats.averageLoadPermille)}</dd>
        <dt>{t("production.diagnostics.peak")}</dt><dd>{load(stats.peakLoadPermille)}</dd>
        <dt>{t("production.diagnostics.budget")}</dt><dd>{stats.overBudgetBlocks} / {stats.measuredBlocks}</dd>
        <dt>{t("production.diagnostics.graph")}</dt><dd>{stats.graphErrors}</dd>
        <dt>{t("production.diagnostics.driver")}</dt><dd>{stats.driverErrors}</dd>
        {stats.trackPeakMicros.map(([id, micros]) => <div key={id} className="studio-audio-diagnostic-track">
          <dt>{tracks.find(track => track.id === id)?.name ?? id}</dt><dd>{(micros / 1000).toFixed(3)} ms</dd>
        </div>)}
      </dl>
      <button type="button" className="btn" onClick={() => void api.vst3RealtimeDiagnostics(true, true).catch(() => setError(true))}>
        {t("production.diagnostics.reset")}
      </button>
    </> : <p>{t("production.diagnostics.idle")}</p>)}
  </details>;
}
