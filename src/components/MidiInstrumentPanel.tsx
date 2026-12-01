import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { convertFileSrc } from "@tauri-apps/api/core";
import { api } from "../lib/api";
import {
  listMidiInputs,
  requestMidiAccess,
  subscribeMidiInput,
  type MidiInputDevice,
} from "../lib/midiInput";
import {
  INSTRUMENT_PROGRAMS,
  SoftSynth,
  type InstrumentProgram,
} from "../lib/midiInstrument";
import { parseSf2, type Sf2Preset } from "../lib/sf2Bank";
import { renderVst3Audition } from "../lib/midiMixRender";
import {
  playScoreDocument,
  quantizeSecondsToTick,
  type ScorePlaybackHandle,
} from "../lib/midiScorePlayer";
import {
  addNote,
  mergeScoreVoiceVst3InstrumentState,
  setScoreVoiceVst3Instrument,
  replaceVoiceControllers,
  type ScoreDocument,
  type ScoreVst3Instrument,
} from "../lib/score";
import { scoreTicksToSeconds } from "../lib/scoreTiming";
import type { Vst3CatalogEntry } from "../lib/types";
import { t } from "../ui/i18n";
import { MidiOutputPanel } from "./MidiOutputPanel";
import { TAKE_PREVIEW_PLAY_EVENT } from "./TakePreviewPlayer";

const DEFAULT_NOTE_TICKS = 240;
const QUANTIZE_TICKS = 120;
const VST3_SAMPLE_RATE = 48_000;
const VST3_RELEASE_TAIL_SEC = 2;
const MIDI_SETTINGS_TABS = ["instrument", "plugin", "midi"] as const;
type MidiSettingsTab = (typeof MIDI_SETTINGS_TABS)[number];

function buildVst3RenderRequest(
  document: ScoreDocument,
  notes: ScoreDocument["voices"][number]["notes"],
) {
  const midiNotes = notes.map((note) => ({
    startFrame: Math.floor(
      scoreTicksToSeconds(document, note.startTick) * VST3_SAMPLE_RATE,
    ),
    endFrame: Math.ceil(
      scoreTicksToSeconds(
        document,
        note.startTick + note.durationTick,
      ) * VST3_SAMPLE_RATE,
    ),
    pitch: note.pitch,
    velocity: note.velocity,
    channel: note.channel,
  }));
  const endSec = notes.reduce(
    (latest, note) =>
      Math.max(
        latest,
        scoreTicksToSeconds(document, note.startTick + note.durationTick),
      ),
    0,
  );
  return {
    midiNotes,
    renderFrames: Math.max(
      1,
      Math.ceil((endSec + VST3_RELEASE_TAIL_SEC) * VST3_SAMPLE_RATE),
    ),
  };
}

type Props = {
  projectId?: string;
  onProjectRefresh?: () => Promise<void>;
  document: ScoreDocument;
  voiceId?: string | null;
  onDocumentChange: (doc: ScoreDocument) => void;
  latencyMs: number;
  onLatencyChange?: (ms: number) => void;
  onError?: (msg: string | null) => void;
  vst3SettingsRequest?: number;
  playbackToolbarTarget?: HTMLElement | null;
  onVoiceChange?: (voiceId: string) => void;
  playbackRange?: { startSeconds: number; endSeconds: number; loop: boolean };
  /** Extraction preview has no project writes or external instrument assignment. */
  auditionOnly?: boolean;
};

function programLabel(program: InstrumentProgram): string {
  switch (program) {
    case "piano":
      return t("midi.program.piano");
    case "epiano":
      return t("midi.program.epiano");
    case "organ":
      return t("midi.program.organ");
    case "bass":
      return t("midi.program.bass");
    case "strings":
      return t("midi.program.strings");
    case "lead":
      return t("midi.program.lead");
    case "pad":
      return t("midi.program.pad");
    case "pluck":
      return t("midi.program.pluck");
    case "drums":
      return t("midi.program.drums");
    default: {
      const _exhaustive: never = program;
      return _exhaustive;
    }
  }
}

function newNoteId(): string {
  return `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function MidiInstrumentPanel({
  projectId,
  onProjectRefresh,
  document,
  voiceId,
  onDocumentChange,
  latencyMs,
  onLatencyChange,
  onError,
  vst3SettingsRequest = 0,
  playbackToolbarTarget,
  onVoiceChange,
  playbackRange,
  auditionOnly = false,
}: Props) {
  const settingsTabId = useId();
  const [settingsTab, setSettingsTab] = useState<MidiSettingsTab>(
    vst3SettingsRequest > 0 ? "plugin" : "instrument",
  );
  const synthRef = useRef<SoftSynth | null>(null);
  const playbackRef = useRef<ScorePlaybackHandle | null>(null);
  const vst3AudioRef = useRef<HTMLAudioElement | null>(null);
  const vst3AuditionContext = useRef<AudioContext | null>(null);
  const vst3AuditionSource = useRef<AudioBufferSourceNode | null>(null);
  const vst3SelectRef = useRef<HTMLSelectElement>(null);
  const vst3PreviewTokenRef = useRef(0);
  const previewSourceRef = useRef({});
  const recordStartRef = useRef<number | null>(null);
  const recordVoiceIdRef = useRef<string | null>(null);
  const activeNotesRef = useRef(
    new Map<number, { startTick: number; velocity: number; pitch: number; channel: number }>(),
  );
  const docRef = useRef(document);
  const onChangeRef = useRef(onDocumentChange);
  const onErrorRef = useRef(onError);
  docRef.current = document;
  onChangeRef.current = onDocumentChange;
  onErrorRef.current = onError;

  const [program, setProgram] = useState<InstrumentProgram>(() =>
    document.voices.find(voice => voice.id === voiceId)?.instrumentProgram
      ?? document.voices.find(voice => voice.notes.length)?.instrumentProgram ?? "piano");
  const [gainDb, setGainDb] = useState(0);
  const [mute, setMute] = useState(false);
  const [solo, setSolo] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [devices, setDevices] = useState<MidiInputDevice[]>([]);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [midiSupported, setMidiSupported] = useState(true);
  const [recording, setRecording] = useState(false);
  const [quantize, setQuantize] = useState(true);
  const [monitorInput, setMonitorInput] = useState(true);
  const [status, setStatus] = useState<string | null>(null);
  const [sf2Presets, setSf2Presets] = useState<Sf2Preset[]>([]);
  const [sf2Preset, setSf2Preset] = useState(0);
  const [sf2Name, setSf2Name] = useState<string | null>(null);
  const [vst3Plugins, setVst3Plugins] = useState<Vst3CatalogEntry[] | null>(null);
  const [vst3PluginKinds, setVst3PluginKinds] = useState<
    Record<string, "effect" | "instrument" | "incompatible">
  >({});
  const [vst3Scanning, setVst3Scanning] = useState(false);
  const [vst3Busy, setVst3Busy] = useState(false);
  const [panelVoiceId, setPanelVoiceId] = useState(
    voiceId ?? document.voices.find((voice) => voice.notes.length > 0)?.id ?? document.voices[0]?.id ?? "",
  );

  useEffect(() => {
    if (vst3SettingsRequest > 0) setSettingsTab("plugin");
  }, [vst3SettingsRequest]);

  useEffect(() => {
    if (settingsTab !== "plugin" || vst3SettingsRequest === 0) return;
    const frame = requestAnimationFrame(() => {
      vst3SelectRef.current?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [settingsTab, vst3SettingsRequest]);

  // Discovery only enumerates installed modules; instantiate the selected plugin later.
  useEffect(() => {
    if (settingsTab !== "plugin" || vst3Plugins !== null) return;
    let cancelled = false;
    setVst3Scanning(true);
    void (async () => {
      try {
        const plugins = await api.vst3ListPlugins();
        if (!cancelled) setVst3Plugins(plugins);
      } catch (error) {
        if (!cancelled) onErrorRef.current?.(error instanceof Error ? error.message : String(error));
      } finally {
        if (!cancelled) setVst3Scanning(false);
      }
    })();
    return () => { cancelled = true; };
  }, [settingsTab, vst3Plugins]);

  useEffect(() => {
    if (!import.meta.env.VITE_CAPTURE) return;
    window.__captureForceMidiRecording = (on) => {
      setRecording(Boolean(on));
      setStatus(on ? "Enregistrement (capture)" : null);
    };
    return () => {
      delete window.__captureForceMidiRecording;
    };
  }, []);

  const recordingRef = useRef(recording);
  const quantizeRef = useRef(quantize);
  const monitorRef = useRef(monitorInput);
  recordingRef.current = recording;
  quantizeRef.current = quantize;
  monitorRef.current = monitorInput;

  useEffect(() => {
    setPanelVoiceId((current) =>
      voiceId && document.voices.some((voice) => voice.id === voiceId)
        ? voiceId
        : document.voices.some((voice) => voice.id === current)
          ? current
          : (document.voices[0]?.id ?? ""),
    );
  }, [voiceId, document.voices]);

  const resolvedVoiceId = document.voices.some(
    (voice) => voice.id === voiceId,
  )
    ? voiceId!
    : document.voices.some((voice) => voice.id === panelVoiceId)
      ? panelVoiceId
      : (document.voices[0]?.id ?? null);
  const voiceIdRef = useRef(resolvedVoiceId);
  voiceIdRef.current = resolvedVoiceId;
  const selectedVoice =
    document.voices.find((voice) => voice.id === resolvedVoiceId) ?? null;
  const vst3Instrument = selectedVoice?.vst3Instrument;
  useEffect(() => {
    setProgram(selectedVoice?.instrumentProgram ?? "piano");
  }, [resolvedVoiceId, selectedVoice?.instrumentProgram]);

  useEffect(() => {
    const synth = new SoftSynth({ latencySec: latencyMs / 1000 });
    synthRef.current = synth;
    return () => {
      vst3PreviewTokenRef.current += 1;
      playbackRef.current?.stop();
      if (vst3AudioRef.current) {
        vst3AudioRef.current.pause();
        vst3AudioRef.current.src = "";
        vst3AudioRef.current = null;
      }
      void vst3AuditionContext.current?.close();
      vst3AuditionContext.current = null;
      vst3AuditionSource.current = null;
      void synth.dispose();
      synthRef.current = null;
    };
    // Intentionally once — latency applied via setLatencyMs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    synthRef.current?.setLatencyMs(latencyMs);
  }, [latencyMs]);

  useEffect(() => {
    const synth = synthRef.current;
    if (!synth) return;
    synth.setProgram(program);
    synth.setGainDb(gainDb);
    synth.setMute(mute);
    synth.setSolo(solo);
    synth.setSoloGate(true);
  }, [program, gainDb, mute, solo]);

  useEffect(() => {
    synthRef.current?.setSf2Preset(sf2Preset);
  }, [sf2Preset]);

  useEffect(() => {
    if (settingsTab !== "midi") return;
    let cancelled = false;
    let access: Awaited<ReturnType<typeof requestMidiAccess>> = null;

    void (async () => {
      access = await requestMidiAccess();
      if (cancelled) return;
      if (!access) {
        setMidiSupported(false);
        setDevices([]);
        return;
      }
      setMidiSupported(true);
      const refresh = () => {
        const list = listMidiInputs(access);
        setDevices(list);
        setDeviceId((prev) =>
          prev && list.some((d) => d.id === prev)
            ? prev
            : (list[0]?.id ?? null),
        );
      };
      refresh();
      access.onstatechange = () => refresh();
    })();

    return () => {
      cancelled = true;
      if (access) access.onstatechange = null;
    };
  }, [settingsTab]);

  useEffect(() => {
    if (!deviceId) return;
    let cancelled = false;
    let sub: { disconnect: () => void } | null = null;

    void (async () => {
      const access = await requestMidiAccess();
      if (cancelled || !access || !deviceId) return;
      sub = subscribeMidiInput(access, deviceId, (msg) => {
        const synth = synthRef.current;
        if (!synth) return;
        const doc = docRef.current;
        const vId = recordVoiceIdRef.current;
        const elapsed = (msg.timeStamp - (recordStartRef.current ?? msg.timeStamp)) / 1000;
        if (msg.type === "controller") {
          if (!recordingRef.current || !vId || recordStartRef.current === null) return;
          const voice = doc.voices.find(item => item.id === vId);
          if (!voice) return;
          const next = replaceVoiceControllers(doc, vId, [
            ...(voice.midiControllers ?? []),
            { id: newNoteId(), channel: msg.channel, tick: quantizeSecondsToTick(elapsed, doc, 1),
              kind: msg.kind, value: msg.value },
          ]);
          docRef.current = next;
          onChangeRef.current(next);
          return;
        }
        const noteKey = msg.channel * 128 + msg.pitch;

        if (msg.type === "noteon") {
          if (monitorRef.current) {
            void synth.noteOn(msg.pitch, msg.velocity);
          }
          if (recordingRef.current && recordStartRef.current != null && vId) {
            const grid = quantizeRef.current ? QUANTIZE_TICKS : 1;
            const tick = quantizeSecondsToTick(elapsed, doc, grid);
            activeNotesRef.current.set(noteKey, {
              startTick: tick,
              velocity: msg.velocity,
              pitch: msg.pitch,
              channel: msg.channel,
            });
          }
          return;
        }

        synth.noteOff(msg.pitch);
        if (!recordingRef.current || !vId) return;
        const active = activeNotesRef.current.get(noteKey);
        if (!active) return;
        activeNotesRef.current.delete(noteKey);
        const grid = quantizeRef.current ? QUANTIZE_TICKS : 1;
        const endTick = quantizeSecondsToTick(elapsed, doc, grid);
        const durationTick = Math.max(
          DEFAULT_NOTE_TICKS,
          endTick - active.startTick,
        );
        const next = addNote(docRef.current, vId, {
          id: newNoteId(),
          startTick: active.startTick,
          durationTick,
          pitch: msg.pitch,
          velocity: active.velocity,
          channel: active.channel,
        });
        docRef.current = next;
        onChangeRef.current(next);
      });
    })();

    return () => {
      cancelled = true;
      sub?.disconnect();
    };
  }, [deviceId]);

  const stopPlayback = useCallback(() => {
    vst3PreviewTokenRef.current += 1;
    vst3AuditionSource.current?.stop();
    vst3AuditionSource.current = null;
    if (vst3AudioRef.current) {
      vst3AudioRef.current.pause();
      vst3AudioRef.current.src = "";
      vst3AudioRef.current = null;
    }
    playbackRef.current?.stop();
    playbackRef.current = null;
    setPlaying(false);
  }, []);

  useEffect(() => {
    stopPlayback();
    setStatus(null);
  }, [resolvedVoiceId, stopPlayback]);

  useEffect(() => { stopPlayback(); }, [playbackRange?.startSeconds, playbackRange?.endSeconds, playbackRange?.loop, stopPlayback]);

  useEffect(() => {
    const stopOtherPreview = (event: Event) => {
      if ((event as CustomEvent).detail === previewSourceRef.current) return;
      stopPlayback();
      setStatus(null);
    };
    window.addEventListener(TAKE_PREVIEW_PLAY_EVENT, stopOtherPreview);
    return () => window.removeEventListener(TAKE_PREVIEW_PLAY_EVENT, stopOtherPreview);
  }, [stopPlayback]);

  function onPlay() {
    onError?.(null);
    window.dispatchEvent(new CustomEvent(TAKE_PREVIEW_PLAY_EVENT, { detail: previewSourceRef.current }));
    if (vst3Instrument && selectedVoice) {
      stopPlayback();
      if (!projectId) {
        onError?.(t("production.midi.previewUnavailable"));
        return;
      }
      const token = ++vst3PreviewTokenRef.current;
      setPlaying(true);
      setStatus(t("midi.vst3.renderingPreview"));
      void (async () => {
        try {
          const request = buildVst3RenderRequest(document, selectedVoice.notes);
          const path = await api.vst3RenderMidiPreview({
            projectId,
            pluginPath: vst3Instrument.pluginPath,
            parameters: vst3Instrument.parameters,
            pluginStateB64: vst3Instrument.stateB64,
            ...request,
          });
          if (token !== vst3PreviewTokenRef.current) return;
          const audio = new Audio(convertFileSrc(path));
          vst3AudioRef.current = audio;
          audio.onended = () => {
            if (token !== vst3PreviewTokenRef.current) return;
            vst3AudioRef.current = null;
            setPlaying(false);
            setStatus(null);
          };
          await audio.play();
          if (token === vst3PreviewTokenRef.current) {
            setStatus(t("midi.vst3.playingPreview"));
          }
        } catch (e) {
          if (token !== vst3PreviewTokenRef.current) return;
          setPlaying(false);
          setStatus(null);
          onError?.(e instanceof Error ? e.message : String(e));
        }
      })();
      return;
    }
    const synth = synthRef.current;
    if (!synth) return;
    stopPlayback();
    setPlaying(true);
    setStatus(t("midi.playing"));
    playbackRef.current = playScoreDocument(synth, document, {
      voiceId: resolvedVoiceId,
      ...playbackRange,
      onEnded: () => {
        setPlaying(false);
        setStatus(null);
        playbackRef.current = null;
      },
    });
  }

  function onStop() {
    stopPlayback();
    synthRef.current?.allNotesOff();
    setStatus(null);
  }

  async function scanVst3Plugins() {
    setVst3Scanning(true);
    setStatus(null);
    try {
      setVst3Plugins(await api.vst3ListPlugins());
    } catch (e) {
      onError?.(e instanceof Error ? e.message : String(e));
    } finally {
      setVst3Scanning(false);
    }
  }

  async function selectVst3Instrument(path: string) {
    if (!resolvedVoiceId) return;
    if (!path) {
      clearVst3Instrument();
      return;
    }
    const plugin = vst3Plugins?.find((item) => item.path === path);
    if (!plugin) return;
    setVst3Busy(true);
    onError?.(null);
    let classified = false;
    try {
      const previous = vst3Instrument?.pluginPath === plugin.path
        ? vst3Instrument
        : null;
      const description = await api.vst3PluginParameters(
        plugin.path,
        previous?.parameters ?? {},
        previous?.stateB64,
        true,
      );
      const kind = description.category.toLowerCase().includes("instrument") &&
        description.hasMidiInput && description.audioOutputs > 0
        ? "instrument"
        : description.audioInputs > 0 &&
            description.audioOutputs > 0 &&
            !description.category.toLowerCase().includes("instrument")
          ? "effect"
          : "incompatible";
      setVst3PluginKinds((items) => ({ ...items, [plugin.path]: kind }));
      classified = true;
      if (
        kind !== "instrument"
      ) {
        throw new Error(t("midi.vst3.notInstrument"));
      }
      stopPlayback();
      const instrument: ScoreVst3Instrument = {
        pluginPath: plugin.path,
        pluginName: plugin.name,
        parameters: previous?.parameters ?? {},
        ...(previous?.stateB64 ? { stateB64: previous.stateB64 } : {}),
      };
      const latestDocument = docRef.current;
      if (!latestDocument.voices.some((voice) => voice.id === resolvedVoiceId)) {
        return;
      }
      const nextDocument = setScoreVoiceVst3Instrument(
        latestDocument,
        resolvedVoiceId,
        instrument,
      );
      docRef.current = nextDocument;
      onChangeRef.current(nextDocument);
      setStatus(t("midi.vst3.selected", { name: plugin.name }));
    } catch (e) {
      if (!classified) {
        setVst3PluginKinds((items) => ({ ...items, [plugin.path]: "incompatible" }));
      }
      onError?.(e instanceof Error ? e.message : String(e));
    } finally {
      setVst3Busy(false);
    }
  }

  async function openVst3Editor() {
    if (!vst3Instrument || !resolvedVoiceId || vst3Busy) return;
    const editorVoiceId = resolvedVoiceId;
    const editorPluginPath = vst3Instrument.pluginPath;
    setVst3Busy(true);
    onError?.(null);
    setStatus(t("midi.vst3.editorOpening"));
    try {
      const result = await api.vst3OpenPluginEditor(
        editorPluginPath,
        vst3Instrument.parameters,
        vst3Instrument.stateB64,
      );
      const latestDocument = docRef.current;
      const nextDocument = mergeScoreVoiceVst3InstrumentState(
        latestDocument,
        editorVoiceId,
        editorPluginPath,
        {
          parameters: result.parameters,
          ...(result.pluginStateB64 ? { stateB64: result.pluginStateB64 } : {}),
        },
      );
      if (nextDocument === latestDocument) {
        setStatus(null);
        onError?.(t("midi.vst3.assignmentChanged"));
        return;
      }
      docRef.current = nextDocument;
      onChangeRef.current(nextDocument);
      setStatus(t("midi.vst3.editorSaved"));
    } catch (e) {
      setStatus(null);
      onError?.(e instanceof Error ? e.message : String(e));
    } finally {
      setVst3Busy(false);
    }
  }

  async function addVst3ToProduction() {
    if (!projectId || !vst3Instrument || !selectedVoice || vst3Busy) return;
    setVst3Busy(true);
    onError?.(null);
    setStatus(t("midi.vst3.renderingTrack"));
    try {
      const request = buildVst3RenderRequest(document, selectedVoice.notes);
      await api.saveScore(projectId, document);
      await api.vst3RenderMidiToMixTrack({
        projectId,
        displayName: `${vst3Instrument.pluginName} — ${selectedVoice.name}`,
        pluginPath: vst3Instrument.pluginPath,
        parameters: vst3Instrument.parameters,
        pluginStateB64: vst3Instrument.stateB64,
        ...request,
      });
      await onProjectRefresh?.();
      setStatus(t("midi.vst3.trackAdded"));
    } catch (e) {
      setStatus(null);
      onError?.(e instanceof Error ? e.message : String(e));
    } finally {
      setVst3Busy(false);
    }
  }

  function clearVst3Instrument() {
    if (!resolvedVoiceId) return;
    stopPlayback();
    onDocumentChange(setScoreVoiceVst3Instrument(document, resolvedVoiceId, null));
    setStatus(null);
  }

  function startRecord() {
    onError?.(null);
    activeNotesRef.current.clear();
    recordStartRef.current = performance.now();
    recordVoiceIdRef.current = voiceIdRef.current;
    setRecording(true);
    setStatus(t("midi.recording"));
  }

  function stopRecord() {
    const vId = recordVoiceIdRef.current;
    if (vId) {
      let doc = docRef.current;
      const elapsed =
        recordStartRef.current != null
          ? (performance.now() - recordStartRef.current) / 1000
          : 0;
      const grid = quantizeRef.current ? QUANTIZE_TICKS : 1;
      let changed = false;
      for (const active of activeNotesRef.current.values()) {
        const endTick = quantizeSecondsToTick(elapsed, doc, grid);
        const durationTick = Math.max(
          DEFAULT_NOTE_TICKS,
          endTick - active.startTick,
        );
        doc = addNote(doc, vId, {
          id: newNoteId(),
          startTick: active.startTick,
          durationTick,
          pitch: active.pitch,
          velocity: active.velocity,
          channel: active.channel,
        });
        synthRef.current?.noteOff(active.pitch);
        changed = true;
      }
      if (changed) {
        docRef.current = doc;
        onChangeRef.current(doc);
      }
    }
    activeNotesRef.current.clear();
    recordStartRef.current = null;
    recordVoiceIdRef.current = null;
    setRecording(false);
    setStatus(t("midi.recordDone"));
  }

  async function auditionPitch(pitch: number) {
    if (vst3Instrument) {
      stopPlayback();
      onError?.(null);
      const token = vst3PreviewTokenRef.current;
      try {
        const context = (vst3AuditionContext.current ??= new AudioContext());
        const channel = selectedVoice?.notes[0]?.channel;
        const buffer = await renderVst3Audition(context, vst3Instrument, { pitch, velocity: 100, channel });
        if (token !== vst3PreviewTokenRef.current) return;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        source.onended = () => {
          source.disconnect();
          if (vst3AuditionSource.current === source) vst3AuditionSource.current = null;
        };
        vst3AuditionSource.current = source;
        source.start();
      } catch (error) {
        if (token === vst3PreviewTokenRef.current) onError?.(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const synth = synthRef.current;
    if (!synth) return;
    await synth.noteOn(pitch, 100);
    window.setTimeout(() => synth.noteOff(pitch), 220);
  }

  function handleSettingsTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (auditionOnly) return;
    const currentIndex = MIDI_SETTINGS_TABS.indexOf(settingsTab);
    const nextIndex = event.key === "ArrowRight"
      ? (currentIndex + 1) % MIDI_SETTINGS_TABS.length
      : event.key === "ArrowLeft"
        ? (currentIndex + MIDI_SETTINGS_TABS.length - 1) % MIDI_SETTINGS_TABS.length
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? MIDI_SETTINGS_TABS.length - 1
            : -1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const nextTab = MIDI_SETTINGS_TABS[nextIndex];
    setSettingsTab(nextTab);
    window.requestAnimationFrame(() => {
      window.document.getElementById(`${settingsTabId}-tab-${nextTab}`)?.focus();
    });
  }

  const playbackControls = (
    <div className="midi-score-playback" role="group" aria-label={t("score.listenNotes")}>
      <button
        type="button"
        className="btn primary midi-score-play"
        disabled={playing || !selectedVoice?.notes.length}
        onClick={onPlay}
      >
        <span aria-hidden="true">▶</span> {t("score.listenNotes")}
      </button>
      <button type="button" className="btn" disabled={!playing} onClick={onStop}>
        <span aria-hidden="true">■</span> {t("midi.stop")}
      </button>
      <span className="midi-score-playback-source">
        <strong>{selectedVoice?.name}</strong>
        <span className="hint">{t("score.listenNotesHint")}</span>
      </span>
      {playing && status && <span role="status" aria-live="polite">{status}</span>}
    </div>
  );

  return (
    <div className="midi-instrument-panel">
      {playbackToolbarTarget ? createPortal(playbackControls, playbackToolbarTarget) : playbackControls}
      <div className="midi-instrument-header">
        <h4>{t("midi.title")}</h4>
        <span className="hint">{t("midi.hint")}</span>
      </div>

      <div
        className="midi-settings-tabs"
        role="tablist"
        aria-label={t("midi.settingsTabs")}
        onKeyDown={handleSettingsTabKeyDown}
      >
        {(auditionOnly ? ["instrument"] as const : MIDI_SETTINGS_TABS).map((tab) => (
          <button
            key={tab}
            id={`${settingsTabId}-tab-${tab}`}
            type="button"
            className="midi-settings-tab"
            role="tab"
            aria-selected={settingsTab === tab}
            aria-controls={`${settingsTabId}-panel-${tab}`}
            tabIndex={settingsTab === tab ? 0 : -1}
            onClick={() => setSettingsTab(tab)}
          >
            {t(`midi.settingsTab.${tab}`)}
          </button>
        ))}
      </div>

      <section
        id={`${settingsTabId}-panel-instrument`}
        className="midi-settings-tabpanel"
        role="tabpanel"
        aria-labelledby={`${settingsTabId}-tab-instrument`}
        hidden={settingsTab !== "instrument"}
        tabIndex={0}
      >
      <div className="midi-instrument-controls">
        <label>
          <span>{t("midi.program")}</span>
          <select
            value={program}
            disabled={sf2Presets.length > 0}
            onChange={(e) => {
              const next = e.target.value as InstrumentProgram;
              setProgram(next);
              if (!resolvedVoiceId || !onDocumentChange) return;
              onDocumentChange({
                ...document,
                version: document.version + 1,
                voices: document.voices.map(voice => voice.id === resolvedVoiceId
                  ? { ...voice, instrumentProgram: next } : voice),
              });
            }}
          >
            {INSTRUMENT_PROGRAMS.map((p) => (
              <option key={p} value={p}>
                {programLabel(p)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{t("midi.sf2")}</span>
          <input
            type="file"
            accept=".sf2,audio/x-sf2"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              void (async () => {
                try {
                  const buf = await file.arrayBuffer();
                  const bank = parseSf2(buf);
                  synthRef.current?.setSf2Bank(bank);
                  setSf2Presets(bank.presets);
                  setSf2Preset(0);
                  setSf2Name(file.name);
                  setStatus(
                    t("midi.sf2.loaded", {
                      name: file.name,
                      n: String(bank.presets.length),
                    }),
                  );
                } catch {
                  synthRef.current?.setSf2Bank(null);
                  setSf2Presets([]);
                  setSf2Name(null);
                  setStatus(t("midi.sf2.failed"));
                }
              })();
            }}
          />
        </label>
        {sf2Presets.length > 0 && (
          <label>
            <span>{t("midi.sf2.preset")}</span>
            <select
              value={sf2Preset}
              onChange={(e) => setSf2Preset(Number(e.target.value))}
            >
              {sf2Presets.map((preset, i) => (
                <option key={`${preset.bank}-${preset.program}-${i}`} value={i}>
                  {preset.bank}:{preset.program} {preset.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          type="button"
          className="btn"
          disabled={!sf2Name}
          onClick={() => {
            synthRef.current?.setSf2Bank(null);
            setSf2Presets([]);
            setSf2Preset(0);
            setSf2Name(null);
            setStatus(t("midi.sf2.cleared"));
          }}
        >
          {t("midi.sf2.clear")}
        </button>
        <label>
          <span>{t("midi.gain")}</span>
          <input
            type="range"
            min={-24}
            max={12}
            step={1}
            value={gainDb}
            onChange={(e) => setGainDb(Number(e.target.value))}
          />
          <span className="mono">{gainDb} dB</span>
        </label>
        <label className="clip-tool-check">
          <input
            type="checkbox"
            checked={mute}
            onChange={(e) => setMute(e.target.checked)}
          />
          <span>{t("midi.mute")}</span>
        </label>
        <label className="clip-tool-check">
          <input
            type="checkbox"
            checked={solo}
            onChange={(e) => setSolo(e.target.checked)}
          />
          <span>{t("midi.solo")}</span>
        </label>
        <label>
          <span>{t("midi.latency")}</span>
          <input
            type="number"
            min={0}
            max={200}
            step={1}
            value={latencyMs}
            onChange={(e) => onLatencyChange?.(Number(e.target.value))}
          />
          <span className="hint">ms</span>
        </label>
      </div>

      </section>

      <section
        id={`${settingsTabId}-panel-plugin`}
        className="midi-settings-tabpanel"
        role="tabpanel"
        aria-labelledby={`${settingsTabId}-tab-plugin`}
        hidden={settingsTab !== "plugin"}
        tabIndex={0}
      >
      <section className="midi-record-block midi-vst3-block">
        <h5>{t("midi.vst3.title")}</h5>
        <p className="hint">{t("midi.vst3.hint")}</p>
        {document.voices.length > 1 && (
          <label>
            <span>{t("midi.voice")}</span>
            <select
              value={resolvedVoiceId ?? ""}
              onChange={(event) => {
                setPanelVoiceId(event.target.value);
                onVoiceChange?.(event.target.value);
              }}
            >
              {document.voices.map((voice) => (
                <option key={voice.id} value={voice.id}>
                  {voice.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="btn-row">
          <label>
            <span>{t("midi.vst3.plugin")}</span>
            <select
              value={vst3Instrument?.pluginPath ?? ""}
              ref={vst3SelectRef}
              aria-label={t("midi.vst3.plugin")}
              disabled={vst3Busy || vst3Scanning}
              onChange={(event) => void selectVst3Instrument(event.target.value)}
            >
              <option value="">{t("midi.vst3.none")}</option>
              {vst3Instrument &&
                !vst3Plugins?.some((plugin) => plugin.path === vst3Instrument.pluginPath) && (
                  <option value={vst3Instrument.pluginPath}>
                    {vst3Instrument.pluginName}
                  </option>
                )}
              {vst3Plugins?.map((plugin) => (
                <option key={plugin.path} value={plugin.path}>
                  {plugin.name}
                  {vst3PluginKinds[plugin.path]
                    ? ` · ${t(`midi.vst3.kind.${vst3PluginKinds[plugin.path]}`)}`
                    : ""}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn"
            disabled={vst3Busy || vst3Scanning}
            onClick={() => void scanVst3Plugins()}
          >
            {vst3Scanning ? t("midi.vst3.scanning") : t("midi.vst3.scan")}
          </button>
        </div>
        {vst3Instrument && (
          <>
            <p className="hint">
              {t("midi.vst3.assigned", { name: vst3Instrument.pluginName })}
            </p>
            <div className="btn-row">
              <button
                type="button"
                className="btn"
                disabled={vst3Busy}
                onClick={() => void openVst3Editor()}
              >
                {vst3Busy
                  ? t("midi.vst3.editorOpening")
                  : t("midi.vst3.openEditor")}
              </button>
              {projectId && (
                <button
                  type="button"
                  className="btn"
                  disabled={
                    vst3Busy || playing || selectedVoice?.notes.length === 0
                  }
                  onClick={() => void addVst3ToProduction()}
                >
                  {vst3Busy
                    ? t("midi.vst3.renderingTrack")
                    : t("midi.vst3.addToProduction")}
                </button>
              )}
              <button
                type="button"
                className="btn"
                disabled={vst3Busy}
                onClick={clearVst3Instrument}
              >
                {t("midi.vst3.clear")}
              </button>
            </div>
          </>
        )}
        {vst3Plugins?.length === 0 && (
          <p className="hint">{t("midi.vst3.noPlugins")}</p>
        )}
      </section>
      </section>

      <div className="btn-row">
        <button
          type="button"
          className="btn"
          onClick={() => void auditionPitch(60)}
        >
          {t("midi.audition")}
        </button>
      </div>

      <section
        id={`${settingsTabId}-panel-midi`}
        className="midi-settings-tabpanel"
        role="tabpanel"
        aria-labelledby={`${settingsTabId}-tab-midi`}
        hidden={settingsTab !== "midi"}
        tabIndex={0}
      >
      <div className="midi-record-block">
        <label>
          <span>{t("midi.device")}</span>
          <select
            value={deviceId ?? ""}
            disabled={!midiSupported || devices.length === 0}
            onChange={(e) => setDeviceId(e.target.value || null)}
          >
            {devices.length === 0 && (
              <option value="">{t("midi.device.empty")}</option>
            )}
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
        {!midiSupported && <p className="hint">{t("midi.unsupported")}</p>}
        <label className="clip-tool-check">
          <input
            type="checkbox"
            checked={quantize}
            onChange={(e) => setQuantize(e.target.checked)}
          />
          <span>{t("midi.quantize")}</span>
        </label>
        <label className="clip-tool-check">
          <input
            type="checkbox"
            checked={monitorInput}
            onChange={(e) => setMonitorInput(e.target.checked)}
          />
          <span>{t("midi.monitor")}</span>
        </label>
        <div className="btn-row">
          {!recording ? (
            <button
              type="button"
              className="btn"
              disabled={!midiSupported || !deviceId}
              onClick={startRecord}
            >
              {t("midi.record")}
            </button>
          ) : (
            <button type="button" className="btn primary" onClick={stopRecord}>
              {t("midi.recordStop")}
            </button>
          )}
        </div>
        <p className="hint">{t("midi.recordHint")}</p>
      </div>

      <MidiOutputPanel document={document} voiceId={resolvedVoiceId} />
      </section>
      {status && <p className="hint">{status}</p>}
    </div>
  );
}

declare global {
  interface Window {
    __captureForceMidiRecording?: (on: boolean) => void;
  }
}
