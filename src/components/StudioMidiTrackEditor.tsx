import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { ScoreDocument } from "../lib/score";
import { MidiInstrumentPanel } from "./MidiInstrumentPanel";
import { PianoRoll } from "./PianoRoll";
import { useAppStore } from "../store/appStore";
import { t } from "../ui/i18n";
import type { PlaybackView } from "./AudioPlayer";
import { scoreTicksToSeconds } from "../lib/scoreTiming";
import "./studioMidiEditor.css";

export function StudioMidiTrackEditor({
  projectId,
  document,
  voiceId,
  onDocumentChange,
  beforeSave,
  onProjectRefresh,
  onError,
  instrumentInspectorPosition = "below",
  vst3SettingsRequest = 0,
  arrangementVoiceIds,
  initialTick,
  playback,
  solo,
  onToggleSolo,
}: {
  projectId: string;
  document: ScoreDocument;
  voiceId: string;
  onDocumentChange: (document: ScoreDocument) => void;
  beforeSave?: () => Promise<void>;
  onProjectRefresh: () => Promise<void>;
  onError: (message: string | null) => void;
  instrumentInspectorPosition?: "below" | "side";
  vst3SettingsRequest?: number;
  arrangementVoiceIds?: readonly string[];
  initialTick?: number;
  playback?: PlaybackView | null;
  solo?: boolean;
  onToggleSolo?: () => void;
}) {
  const settings = useAppStore((state) => state.settings);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const instrumentSettingsRef = useRef<HTMLDetailsElement>(null);
  const [loop, setLoop] = useState(false);
  const setPlaybackLoop = playback?.setLoop;
  const voice = document.voices.find(item => item.id === voiceId);
  const duration = scoreTicksToSeconds(document, voice?.notes.reduce((end, note) =>
    Math.max(end, note.startTick + note.durationTick), 0) ?? 0);
  const start = scoreTicksToSeconds(document, voice?.notes.reduce((first, note) =>
    Math.min(first, note.startTick), Infinity) ?? 0);
  useEffect(() => {
    if (!loop || duration <= start || !setPlaybackLoop) return;
    setPlaybackLoop({ start, end: duration });
    return () => setPlaybackLoop(null);
  }, [loop, duration, start, setPlaybackLoop]);

  useEffect(() => {
    if (vst3SettingsRequest > 0 && instrumentSettingsRef.current) {
      instrumentSettingsRef.current.open = true;
    }
  }, [vst3SettingsRequest]);

  async function save() {
    if (saving) return;
    setSaving(true);
    setSaveMessage(null);
    onError(null);
    try {
      await beforeSave?.();
      const result = await api.saveScore(projectId, document, true);
      onDocumentChange({ ...document, id: result.project.activeScoreId ?? result.scoreId });
      await onProjectRefresh();
      setSaveMessage(t("production.midi.saved"));
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="studio-midi-edit-content"
      data-inspector-position={instrumentInspectorPosition}
    >
      <div className="studio-midi-edit-toolbar">
        <strong>{t("production.midi.pianoRoll")}</strong>
        {playback && <button type="button" className="btn" disabled={!playback.ready || playback.loading}
          onClick={() => void playback.toggle().catch(error => onError(String(error)))}>
          {t(playback.playing ? "player.pause" : "player.play")}
        </button>}
        {onToggleSolo && <button type="button" className="btn" aria-pressed={solo} onClick={onToggleSolo}>
          {t("production.midi.solo")}
        </button>}
        {setPlaybackLoop && <button type="button" className="btn" aria-pressed={loop} disabled={duration <= start}
          onClick={() => setLoop(value => !value)}>{t("production.midi.loop")}</button>}
        {saveMessage && <span role="status">{saveMessage}</span>}
        <button type="button" className="btn primary" disabled={saving} onClick={() => void save()}>
          {saving ? t("production.midi.saving") : t("production.midi.save")}
        </button>
      </div>
      <PianoRoll
        document={document}
        initialVoiceId={voiceId}
        activeVoiceId={arrangementVoiceIds ? voiceId : undefined}
        arrangementVoiceIds={arrangementVoiceIds}
        initialTick={initialTick}
        transportPlaying={playback?.playing}
        saving={saving}
        compactRows
        onChange={onDocumentChange}
        onError={onError}
      />
      <details
        ref={instrumentSettingsRef}
        className="studio-midi-instrument-settings"
        inert={saving || undefined}
      >
        <summary>{t("production.midi.instrumentSettings")}</summary>
        <MidiInstrumentPanel
          projectId={projectId}
          onProjectRefresh={onProjectRefresh}
          document={document}
          voiceId={voiceId}
          onDocumentChange={onDocumentChange}
          latencyMs={settings?.audioLatencyMs ?? 20}
          onLatencyChange={async (ms) => {
            if (!settings) return;
            try {
              await api.updateSettings({ ...settings, audioLatencyMs: ms });
              await useAppStore.getState().refreshSettings();
            } catch (error) {
              onError(error instanceof Error ? error.message : String(error));
            }
          }}
          onError={onError}
          vst3SettingsRequest={vst3SettingsRequest}
        />
      </details>
    </div>
  );
}
