import { useCallback, useEffect, useId, useRef, useState } from "react";
import { fetchDecode } from "../../lib/playback";
import { t } from "../../ui/i18n";
import { TAKE_PREVIEW_PLAY_EVENT } from "../TakePreviewPlayer";

export function IsolationPreview({ stemPath, originalPath, durationMs }: {
  stemPath?: string;
  originalPath?: string;
  durationMs: number;
}) {
  const hintId = useId();
  const client = useRef<AudioContext | null>(null);
  const loaded = useRef<[AudioBuffer, AudioBuffer] | null>(null);
  const current = useRef<{ stem: AudioBufferSourceNode; original: AudioBufferSourceNode } | null>(null);
  const gains = useRef<[GainNode, GainNode] | null>(null);
  const ticket = useRef(0);
  const amountRef = useRef(0);
  const [amount, setAmount] = useState(0);
  const [phase, setPhase] = useState<"idle" | "loading" | "playing">("idle");
  const [error, setError] = useState<string | null>(null);
  const [unaligned, setUnaligned] = useState(false);
  const available = Boolean(stemPath && originalPath) && !unaligned;

  const stop = useCallback(() => {
    ticket.current++;
    const active = current.current;
    current.current = null;
    gains.current = null;
    active?.stem.stop();
    active?.original.stop();
    setPhase("idle");
  }, []);

  useEffect(() => {
    function stopPlayback(event: Event) {
      if ((event as CustomEvent).detail !== client.current) stop();
    }
    window.addEventListener(TAKE_PREVIEW_PLAY_EVENT, stopPlayback);
    return () => {
      window.removeEventListener(TAKE_PREVIEW_PLAY_EVENT, stopPlayback);
      ticket.current++;
      current.current = null;
      gains.current = null;
      loaded.current = null;
      const ctx = client.current;
      client.current = null;
      if (ctx) void ctx.close().catch(() => undefined);
    };
  }, [stop]);

  function changeAmount(next: number) {
    setAmount(next);
    amountRef.current = next;
    const pair = gains.current;
    const ctx = client.current;
    if (!pair || !ctx) return;
    const time = ctx.currentTime;
    // Both gains use the same time constant so their sum remains one during the change.
    pair[0].gain.setTargetAtTime(1 - next / 100, time, 0.008);
    pair[1].gain.setTargetAtTime(next / 100, time, 0.008);
  }

  async function play() {
    if (!stemPath || !originalPath || !available) return;
    const invocation = ++ticket.current;
    setError(null);
    setPhase("loading");
    try {
      const ctx = client.current ?? (client.current = new AudioContext());
      await ctx.resume();
      const buffers = loaded.current ?? await Promise.all([
        fetchDecode(ctx, stemPath), fetchDecode(ctx, originalPath),
      ]);
      if (invocation !== ticket.current) return;
      const [stemBuffer, originalBuffer] = buffers;
      const expectedFrames = Math.round(durationMs * ctx.sampleRate / 1000);
      if (Math.abs(stemBuffer.length - originalBuffer.length) > 2
          || Math.abs(stemBuffer.length - expectedFrames) > Math.ceil(ctx.sampleRate / 1000)) {
        setUnaligned(true);
        setError(t("production.isolation.lengthMismatch"));
        setPhase("idle");
        return;
      }
      loaded.current = buffers;
      const stem = ctx.createBufferSource();
      const original = ctx.createBufferSource();
      const stemGain = ctx.createGain();
      const originalGain = ctx.createGain();
      stem.buffer = stemBuffer;
      original.buffer = originalBuffer;
      stemGain.gain.value = 1 - amountRef.current / 100;
      originalGain.gain.value = amountRef.current / 100;
      stem.connect(stemGain).connect(ctx.destination);
      original.connect(originalGain).connect(ctx.destination);
      window.dispatchEvent(new CustomEvent(TAKE_PREVIEW_PLAY_EVENT, { detail: ctx }));
      current.current = { stem, original };
      gains.current = [stemGain, originalGain];
      stem.onended = () => {
        stemGain.disconnect();
        if (current.current?.stem !== stem) return;
        current.current = null;
        gains.current = null;
        setPhase("idle");
      };
      original.onended = () => originalGain.disconnect();
      const start = ctx.currentTime + 0.025;
      const duration = Math.min(stemBuffer.duration, originalBuffer.duration);
      stem.start(start, 0, duration);
      original.start(start, 0, duration);
      setPhase("playing");
    } catch (failure) {
      if (invocation !== ticket.current) return;
      setPhase("idle");
      setError(failure instanceof Error ? failure.message : t("candidates.listenError"));
    }
  }


  return (
    <div className="isolation-preview">
      <p className="hint" id={hintId}>
        {t(stemPath && originalPath ? "production.isolation.hint" : "production.isolation.unavailable")}
      </p>
      <label className="isolation-preview-slider">
        {t("production.isolation.amount")}
        <input type="range" min="0" max="100" step="1" value={amount}
          aria-valuetext={`${amount}%`} aria-describedby={hintId} disabled={!available}
          onChange={(event) => changeAmount(event.currentTarget.valueAsNumber)} />
        <output aria-hidden="true">{amount}%</output>
      </label>
      <button type="button" className="btn" disabled={!available} aria-describedby={hintId}
        onClick={() => phase === "idle" ? void play() : stop()}>
        {t(phase === "idle" ? "production.isolation.play" : "production.isolation.stop")}
      </button>
      {phase === "loading" && <p className="hint" role="status">{t("player.loading")}</p>}
      {error && <p className="hint error" role="alert">{error}</p>}
    </div>
  );
}
