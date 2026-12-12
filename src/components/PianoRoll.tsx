import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type CSSProperties,
} from "react";
import {
  filterNotesInPianoViewportIndexed,
  filterSectionMarkersInPianoViewport,
  buildPianoNotesIndex,
  shouldSyncPianoScrollViewport,
} from "../lib/pianoRollViewport";
import type { AbcVoiceTarget, ModeName, ScoreDocument, ScoreVoice, SectionKind } from "../lib/score";
import {
  primaryVoiceId,
  quantizeScore,
  removeChord,
  removeSection,
  replaceVoiceControllers,
  setVoiceAbcRole,
  updateScoreKey,
  updateScoreMeter,
  updateScoreTempo,
  upsertChord,
  upsertSection,
} from "../lib/score";
import { SoftSynth, type InstrumentProgram } from "../lib/midiInstrument";
import { renderVst3Audition } from "../lib/midiMixRender";
import { createPencilStroke, scaleDegree } from "../lib/pianoRollTools";
import { midiPitchName } from "../lib/midiPitchName";
import { clampPianoDurationDelta, movePianoNotes, quantizePianoNotes, replaceVoiceNotes, resizePianoNotes } from "../lib/pianoRollEdits";
import { t } from "../ui/i18n";
import { PianoControllerLane } from "./PianoControllerLane";
import { api } from "../lib/api";
import { isTauriRuntime } from "../lib/runtimeHost";
import { subscribePlaybackPosition } from "../lib/playbackPosition";
import { scoreSecondsToTicks } from "../lib/scoreTiming";

const GRID_DIVISIONS = [1, 2, 3, 4, 6, 8, 12, 16];
const SECTION_KINDS: SectionKind[] = [
  "intro",
  "verse",
  "prechorus",
  "chorus",
  "bridge",
  "interlude",
  "outro",
  "other",
];

const TONICS = [
  "C",
  "G",
  "D",
  "A",
  "E",
  "B",
  "F#",
  "Db",
  "Ab",
  "Eb",
  "Bb",
  "F",
];

const PITCH_MIN = 48;
const PITCH_MAX = 84;
const PX_PER_TICK = 0.04;
/** Minimum touch target for notes in the standard piano roll. */
const NOTE_HIT_PX = 44;
const QUANTIZE_TICKS = 120;
const PIANO_KEYBOARD_WIDTH = 56;
const PIANO_RULER_HEIGHT = 28;
const ZOOM_LEVELS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const ROW_SIZES = [0, 12, 18, 24, 32];
const TOUCH_ROW_SIZES = [0, 56, 68];
const COMMON_METERS = ["2/2", "3/2", "2/4", "3/4", "4/4", "5/4", "6/4", "7/4", "3/8", "5/8", "6/8", "7/8", "9/8", "11/8", "12/8"];

type Props = {
  document: ScoreDocument;
  onChange: (doc: ScoreDocument) => void;
  onError?: (msg: string | null) => void;
  initialVoiceId?: string;
  /** Compact, desktop-only pitch rows for the Studio dock. */
  compactRows?: boolean;
  activeVoiceId?: string | null;
  onVoiceChange?: (voiceId: string | null) => void;
  arrangementVoiceIds?: readonly string[];
  initialTick?: number;
  transportPlaying?: boolean;
  saving?: boolean;
};

type PianoNote = ScoreVoice["notes"][number];
type NoteEdit = { before: PianoNote[]; after: PianoNote[] };

export function PianoRoll({ document, onChange, onError, initialVoiceId, compactRows = false, activeVoiceId, onVoiceChange, arrangementVoiceIds, initialTick, transportPlaying, saving }: Props) {
  const coarsePointer = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
  const useCompactRows = compactRows && !coarsePointer;
  const [viewportHeight, setViewportHeight] = useState(0);
  const fittedRowHeight = Math.floor((viewportHeight - PIANO_RULER_HEIGHT) / (PITCH_MAX - PITCH_MIN + 1));
  const [rowSize, setRowSize] = useState(0);
  const rowSizes = coarsePointer ? TOUCH_ROW_SIZES : ROW_SIZES;
  const ROW_H = rowSize || (coarsePointer ? NOTE_HIT_PX : useCompactRows ? Math.max(7, fittedRowHeight) : 14);
  const [pencil, setPencil] = useState(false);
  const [preview, setPreview] = useState<{ column: number; pitch: number }[]>([]);
  const [scale, setScale] = useState("off");
  const noteHitHeightPx = ROW_H;
  const defaultVoice = primaryVoiceId(document);
  const [internalVoiceId, setInternalVoiceId] = useState<string | null>(initialVoiceId ?? defaultVoice);
  const voiceId = activeVoiceId === undefined ? internalVoiceId : activeVoiceId;
  const setVoiceId = useCallback((id: string | null) => {
    setInternalVoiceId(id);
    onVoiceChange?.(id);
  }, [onVoiceChange]);
  const voice = document.voices.find((v) => v.id === voiceId) ?? null;
  const [referenceIds, setReferenceIds] = useState<string[]>([]);
  const [zoom, setZoom] = useState(1);
  const zoomAnchor = useRef<number | null>(null);
  const referenceVoices = useMemo(() => document.voices.filter(v =>
    v.id !== voiceId && referenceIds.includes(v.id) && arrangementVoiceIds?.includes(v.id),
  ), [document.voices, voiceId, referenceIds, arrangementVoiceIds]);
  const referenceNotes = useMemo(() => referenceVoices.flatMap(v =>
    v.notes.map(note => ({ ...note, id: `${v.id}:${note.id}`, voiceName: v.name })),
  ), [referenceVoices]);
  const pitchBounds = useMemo(() => {
    let min = PITCH_MIN;
    let max = PITCH_MAX;
    let noteMin = Infinity;
    let noteMax = -Infinity;
    for (const note of voice?.notes ?? []) {
      if (!Number.isFinite(note.pitch) || note.pitch < 0 || note.pitch > 127) continue;
      min = Math.min(min, Math.max(0, Math.floor(note.pitch) - 3));
      max = Math.max(max, Math.min(127, Math.ceil(note.pitch) + 3));
      noteMin = Math.min(noteMin, note.pitch);
      noteMax = Math.max(noteMax, note.pitch);
    }
    for (const note of referenceNotes) {
      min = Math.min(min, note.pitch);
      max = Math.max(max, note.pitch);
    }
    return { min, max, center: Number.isFinite(noteMin) ? (noteMin + noteMax) / 2 : (min + max) / 2 };
  }, [voice?.notes, referenceNotes]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Set<string>>(() => new Set());
  const [history, setHistory] = useState<Record<string, { undo: NoteEdit[]; redo: NoteEdit[] }>>({});
  const [clipboard, setClipboard] = useState<{ notes: PianoNote[]; ppq: number } | null>(null);
  const [pasteAt, setPasteAt] = useState(0);
  const [marquee, setMarquee] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const [drag, setDrag] = useState<{ ids: Set<string>; ticks: number; semitones: number; resize: boolean } | null>(null);
  const session = useRef<AbortController | null>(null);
  const [transposeOffset, setTransposeOffset] = useState(0);
  const [focusedNoteId, setFocusedNoteId] = useState<string | null>(null);
  const focusedNoteIdRef = useRef<string | null>(null);
  const [sectionKind, setSectionKind] = useState<SectionKind>("verse");
  const [pendingQuantize, setPendingQuantize] = useState(false);
  const quantizeButton = useRef<HTMLButtonElement>(null);
  const [division, setDivision] = useState(4);
  const [quantizeDivision, setQuantizeDivision] = useState(4);
  const [strength, setStrength] = useState(100);
  const [quantizeTarget, setQuantizeTarget] = useState<"start" | "end" | "both">("start");
  const [quantizeSelection, setQuantizeSelection] = useState(false);
  const [showVelocity, setShowVelocity] = useState(false);
  const [showControllers, setShowControllers] = useState(false);

  useEffect(() => {
    if (!import.meta.env.VITE_CAPTURE) return;
    window.__captureForcePianoQuantize = () => setPendingQuantize(true);
    return () => {
      delete window.__captureForcePianoQuantize;
    };
  }, []);
  const [chordSymbol, setChordSymbol] = useState("C");
  const [chordTick, setChordTick] = useState(0);
  const tempo = document.tempoMap[0]?.quarterBpm ?? 120;
  const key = document.keySignatures[0] ?? { tick: 0, tonic: "C", mode: "major" as ModeName };
  const [root, mode] = scale.split("/");
  const guide = scale === "project" ? key : { tonic: root, mode: mode as ModeName };
  const showGuide = arrangementVoiceIds && scale !== "off";
  const flats = Boolean(showGuide && (guide.tonic.includes("b") || guide.tonic === "F" ||
    (guide.mode === "minor" && ["C", "D", "G"].includes(guide.tonic))));
  function degree(pitch: number) {
    return showGuide ? scaleDegree(pitch, guide.tonic, guide.mode) : undefined;
  }
  const meter = document.timeSignatures.find(signature => signature.tick === 0) ?? {
    tick: 0,
    numerator: 4,
    denominator: 4,
  };
  const selectedNote = voice?.notes.find((n) => n.id === selectedId) ?? null;
  const auditionRef = useRef<SoftSynth | null>(null);
  const auditionContext = useRef<AudioContext | null>(null);
  const auditionAudio = useRef<AudioBufferSourceNode | null>(null);
  const auditionTimer = useRef<number | undefined>(undefined);
  const auditionToken = useRef(0);
  const auditionQueue = useRef(Promise.resolve());
  const previewInstrument = voice?.vst3Instrument;
  const previewPluginPath = previewInstrument?.pluginPath;
  const scrollRef = useRef<HTMLDivElement>(null);
  const rollRef = useRef<HTMLDivElement>(null);
  const playhead = useRef<HTMLSpanElement>(null);
  const playbackSeconds = useRef(0);
  const velocityViewport = useRef<HTMLDivElement>(null);
  const controllerViewport = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const centeredVoiceIdRef = useRef<string | null>(null);
  const verticalAnchor = useRef<{ row: number; offset: number } | null>(null);
  const hScrollRef = useRef({ left: 0, width: 844 });
  const [hScroll, setHScroll] = useState({ left: 0, width: 844 });

  const clearFocusedNote = useCallback(() => {
    focusedNoteIdRef.current = null;
    setFocusedNoteId(null);
  }, []);

  const syncScrollViewport = useCallback(() => {
    scrollRafRef.current = null;
    const el = scrollRef.current;
    if (!el) return;
    if (useCompactRows) setViewportHeight(el.clientHeight);
    const active = globalThis.document.activeElement;
    if (
      active instanceof HTMLButtonElement &&
      active.classList.contains("piano-note") &&
      active.dataset.noteId
    ) {
      focusedNoteIdRef.current = active.dataset.noteId;
    }
    const nextLeft = el.scrollLeft;
    if (velocityViewport.current) velocityViewport.current.scrollLeft = nextLeft;
    if (controllerViewport.current) controllerViewport.current.scrollLeft = nextLeft;
    const nextWidth = Math.max(1, (el.clientWidth || 900) - PIANO_KEYBOARD_WIDTH);
    if (
      !shouldSyncPianoScrollViewport(hScrollRef.current, nextLeft, nextWidth)
    ) {
      return;
    }
    const next = { left: nextLeft, width: nextWidth };
    hScrollRef.current = next;
    setHScroll(next);
  }, [useCompactRows]);

  useEffect(() => {
    const synth = new SoftSynth({ latencySec: 0.01 });
    auditionRef.current = synth;
    return () => {
      window.clearTimeout(auditionTimer.current);
      void synth.dispose();
      void auditionContext.current?.close();
      auditionContext.current = null;
      auditionRef.current = null;
    };
  }, []);

  const stopAudition = useCallback(() => {
    auditionToken.current += 1;
    window.clearTimeout(auditionTimer.current);
    auditionRef.current?.allNotesOff();
    auditionAudio.current?.stop();
    auditionAudio.current = null;
    if (voiceId && previewPluginPath && isTauriRuntime()) {
      void api.vst3RealtimePreviewNote(voiceId, previewPluginPath, null).catch(() => undefined);
    }
  }, [voiceId, previewPluginPath]);

  function audition(pitch: number, velocity = 95, channel = 0) {
    const synth = auditionRef.current;
    if (!synth) return;
    window.clearTimeout(auditionTimer.current);
    synth.allNotesOff();
    auditionAudio.current?.stop();
    auditionAudio.current = null;
    const token = ++auditionToken.current;
    const program: InstrumentProgram = voice?.instrumentProgram ?? "piano";
    auditionQueue.current = auditionQueue.current.then(async () => {
      if (token !== auditionToken.current) return;
      if (previewInstrument) {
        const native = voiceId && arrangementVoiceIds && channel === 0 && isTauriRuntime()
          ? await api.vst3RealtimePreviewNote(voiceId, previewInstrument.pluginPath, pitch, velocity).catch(() => false)
          : false;
        if (token !== auditionToken.current || native) return;
        if (!isTauriRuntime()) throw new Error(t("production.midi.previewUnavailable"));
        const context = (auditionContext.current ??= new AudioContext());
        const buffer = await renderVst3Audition(context, previewInstrument, { pitch, velocity, channel });
        if (token !== auditionToken.current) return;
        const audio = context.createBufferSource();
        audio.buffer = buffer;
        audio.connect(context.destination);
        audio.onended = () => {
          audio.disconnect();
          if (auditionAudio.current === audio) auditionAudio.current = null;
        };
        auditionAudio.current = audio;
        audio.start();
        return;
      }
      synth.setProgram(program);
      await synth.noteOn(pitch, velocity);
      if (token !== auditionToken.current) {
        synth.allNotesOff();
        return;
      }
      auditionTimer.current = window.setTimeout(() => synth.noteOff(pitch), 180);
    }).catch(error => {
      if (token === auditionToken.current) onError?.(error instanceof Error ? error.message : String(error));
    });
  }

  useEffect(() => {
    if (!voiceId || !document.voices.some((v) => v.id === voiceId)) {
      setVoiceId(primaryVoiceId(document));
    }
  }, [document, voiceId, setVoiceId]);

  const changeRowSize = useCallback((size: number, cursorY?: number) => {
    const el = scrollRef.current;
    if (!el || size === rowSize) return;
    const offset = Math.max(0, cursorY ?? (el.clientHeight - PIANO_RULER_HEIGHT) / 2);
    verticalAnchor.current = { row: (el.scrollTop + offset) / ROW_H, offset };
    setRowSize(size);
  }, [ROW_H, rowSize]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const centerKey = `${voice?.id}:${pitchBounds.min}:${pitchBounds.max}:${ROW_H}`;
    const anchor = verticalAnchor.current;
    verticalAnchor.current = null;
    if (!el || !voice) return;
    if (anchor) {
      centeredVoiceIdRef.current = centerKey;
      el.scrollTop = anchor.row * ROW_H - anchor.offset;
      return;
    }
    if (centeredVoiceIdRef.current === centerKey) return;
    centeredVoiceIdRef.current = centerKey;
    const targetTop =
      (pitchBounds.max - pitchBounds.center) * ROW_H +
      PIANO_RULER_HEIGHT -
      el.clientHeight / 2;
    el.scrollTop = Math.min(
      Math.max(0, el.scrollHeight - el.clientHeight),
      Math.max(0, targetTop),
    );
  }, [voice, pitchBounds, ROW_H, rowSize]);

  useEffect(() => {
    clearFocusedNote();
    setSelectedId(null);
    setSelection(new Set());
    setPasteAt(0);
    setPendingQuantize(false);
    setDrag(null);
    setMarquee(null);
    setPreview([]);
    return () => {
      session.current?.abort();
    };
  }, [voiceId, clearFocusedNote]);
  useEffect(() => {
    return stopAudition;
  }, [stopAudition]);
  const wasPlaying = useRef(transportPlaying);
  useEffect(() => {
    if (wasPlaying.current && !transportPlaying) stopAudition();
    wasPlaying.current = transportPlaying;
  }, [transportPlaying, stopAudition]);

  const handleNoteFocus = useCallback((noteId: string) => {
    focusedNoteIdRef.current = noteId;
    setFocusedNoteId(noteId);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    syncScrollViewport();

    const onFocusIn = (e: Event) => {
      const target = e.target;
      if (
        target instanceof HTMLButtonElement &&
        target.classList.contains("piano-note") &&
        target.dataset.noteId
      ) {
        focusedNoteIdRef.current = target.dataset.noteId;
        setFocusedNoteId(target.dataset.noteId);
      }
    };

    const onFocusOut = (e: Event) => {
      const focusEvent = e as FocusEvent;
      const leaving = focusEvent.target;
      if (
        !(leaving instanceof HTMLButtonElement) ||
        !leaving.classList.contains("piano-note")
      ) {
        return;
      }
      const next = focusEvent.relatedTarget;
      if (
        next instanceof HTMLButtonElement &&
        next.classList.contains("piano-note") &&
        el.contains(next)
      ) {
        return;
      }
      clearFocusedNote();
    };

    const onScroll = () => {
      if (scrollRafRef.current != null) return;
      scrollRafRef.current = requestAnimationFrame(syncScrollViewport);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("focusin", onFocusIn, true);
    el.addEventListener("focusout", onFocusOut, true);
    const ro = new ResizeObserver(onScroll);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("focusin", onFocusIn, true);
      el.removeEventListener("focusout", onFocusOut, true);
      ro.disconnect();
      if (scrollRafRef.current != null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [clearFocusedNote, syncScrollViewport]);
  useEffect(() => { syncScrollViewport(); }, [showVelocity, showControllers, syncScrollViewport]);

  const maxTick = useMemo(() => {
    let m = 3840;
    for (const n of voice?.notes ?? []) {
      m = Math.max(m, n.startTick + n.durationTick + 960);
    }
    for (const n of referenceNotes) m = Math.max(m, n.startTick + n.durationTick + 960);
    for (const event of voice?.midiControllers ?? []) m = Math.max(m, event.tick + 960);
    for (const s of document.sections) {
      m = Math.max(m, s.startTick + 1920);
    }
    return m;
  }, [voice, document.sections, referenceNotes]);

  const pxPerTick = Math.max(PX_PER_TICK, hScroll.width / (document.ppq * 32)) * zoom;
  const width = Math.max(640, maxTick * pxPerTick, hScroll.width * Math.max(1, zoom));
  const height = (pitchBounds.max - pitchBounds.min + 1) * ROW_H;
  const visibleMeasures = useMemo(() => {
    const signatures = [meter, ...document.timeSignatures.filter(event => event.tick > 0)]
      .sort((a, b) => a.tick - b.tick);
    const firstTick = Math.max(0, (hScroll.left - 420) / pxPerTick);
    const lastTick = Math.min(width, hScroll.left + hScroll.width + 420) / pxPerTick;
    const measures: { bar: number; left: number; width: number; beats: number[] }[] = [];
    let bar = 1;
    for (let index = 0; index < signatures.length; index++) {
      const { tick, numerator, denominator } = signatures[index];
      if (tick >= lastTick) break;
      const end = Math.min(width / pxPerTick, signatures[index + 1]?.tick ?? Infinity);
      const beatTicks = document.ppq * 4 / Math.max(1, denominator);
      const barTicks = Math.max(1, numerator) * beatTicks;
      const count = Math.ceil((end - tick) / barTicks);
      const firstBar = Math.max(0, Math.floor((firstTick - tick) / barTicks));
      const lastBar = Math.min(count, Math.ceil((lastTick - tick) / barTicks));
      for (let offset = firstBar; offset < lastBar; offset++) {
        const start = tick + offset * barTicks;
        const length = Math.min(end - start, barTicks);
        const beats = Array.from({ length: Math.max(0, Math.ceil(length / beatTicks - 1e-8) - 1) },
          (_, beat) => (beat + 1) * beatTicks * pxPerTick);
        measures.push({ bar: bar + offset, left: start * pxPerTick, width: length * pxPerTick, beats });
      }
      bar += count;
    }
    return measures;
  }, [document.ppq, document.timeSignatures, meter.tick, meter.numerator, meter.denominator, hScroll, pxPerTick, width]);
  const editStep = Math.max(1, Math.round(document.ppq / division));
  const changeZoom = useCallback((next: number, anchor?: number) => {
    if (next === zoom) return;
    const el = scrollRef.current;
    const center = anchor ?? hScroll.width / 2;
    if (el) zoomAnchor.current = (el.scrollLeft + center) * next / zoom - center;
    setZoom(next);
  }, [zoom, hScroll.width]);

  const studio = Boolean(arrangementVoiceIds);
  useEffect(() => {
    const el = scrollRef.current;
    if (!studio || !el) return;
    function wheel(event: WheelEvent) {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      if (event.buttons) return;
      const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
      if (event.shiftKey) {
        const next = rowSizes[rowSizes.indexOf(rowSize) - Math.sign(event.deltaY)];
        if (next !== undefined) changeRowSize(next, event.clientY - bounds.top - PIANO_RULER_HEIGHT);
        return;
      }
      const next = ZOOM_LEVELS[ZOOM_LEVELS.indexOf(zoom) - Math.sign(event.deltaY)];
      if (!next) return;
      changeZoom(next, Math.max(0, event.clientX - bounds.left - PIANO_KEYBOARD_WIDTH));
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [studio, zoom, changeZoom, changeRowSize, rowSize, rowSizes]);

  useLayoutEffect(() => {
    if (zoomAnchor.current === null || !scrollRef.current) return;
    scrollRef.current.scrollLeft = zoomAnchor.current;
    zoomAnchor.current = null;
  }, [zoom]);
  useEffect(() => {
    if (!arrangementVoiceIds) return;
    const position = (seconds: number) => {
      playbackSeconds.current = seconds;
      const left = scoreSecondsToTicks(document, seconds) * pxPerTick;
      if (playhead.current) {
        playhead.current.hidden = left >= width;
        if (left < width) playhead.current.style.left = `${left}px`;
      }
    };
    position(playbackSeconds.current);
    return subscribePlaybackPosition(position);
  }, [arrangementVoiceIds, document, pxPerTick, width]);
  const lastInitialTick = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (initialTick === undefined) {
      lastInitialTick.current = undefined;
      return;
    }
    if (lastInitialTick.current === initialTick || !scrollRef.current) return;
    lastInitialTick.current = initialTick;
    scrollRef.current.scrollLeft = initialTick * pxPerTick;
    setPasteAt(initialTick);
  }, [initialTick, pxPerTick]);
  const notesIndex = useMemo(
    () => buildPianoNotesIndex(voice?.notes ?? [], pxPerTick),
    [voice?.notes, pxPerTick],
  );
  const referenceIndex = useMemo(() => buildPianoNotesIndex(referenceNotes, pxPerTick), [referenceNotes, pxPerTick]);
  const visibleReferences = useMemo(() => filterNotesInPianoViewportIndexed(referenceIndex, hScroll.left, hScroll.width),
    [referenceIndex, hScroll.left, hScroll.width]);

  const visibleNotes = useMemo(
    () =>
      filterNotesInPianoViewportIndexed(notesIndex, hScroll.left, hScroll.width, {
        selectedId,
        focusedId: focusedNoteIdRef.current ?? focusedNoteId,
      }),
    [notesIndex, hScroll.left, hScroll.width, selectedId, focusedNoteId],
  );

  const visibleSections = useMemo(
    () =>
      filterSectionMarkersInPianoViewport(
        document.sections,
        hScroll.left,
        hScroll.width,
        pxPerTick,
      ),
    [document.sections, hScroll.left, hScroll.width, pxPerTick],
  );

  function pitchToY(pitch: number): number {
    return (pitchBounds.max - pitch) * ROW_H;
  }

  function yToPitch(y: number): number {
    const p = pitchBounds.max - Math.floor(y / ROW_H);
    return Math.min(pitchBounds.max, Math.max(pitchBounds.min, p));
  }

  function onCanvasClick(e: MouseEvent<HTMLDivElement>) {
    if (!voiceId || !voice || pencil) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const step = e.altKey ? 1 : editStep;
    const startTick = Math.max(0, Math.round(x / pxPerTick / step) * step);
    setPasteAt(startTick);
    if (e.detail === 2) {
      const pitch = yToPitch(y);
      const note = { id: `n-${crypto.randomUUID()}`, startTick, durationTick: document.ppq, pitch, velocity: 90 };
      editNotes([...voice.notes, note]);
      selectNote(note);
      rollRef.current?.focus({ preventScroll: true });
    }
  }

  const voiceHistory = voiceId ? history[voiceId] : undefined;
  const canUndo = voiceHistory?.undo.at(-1)?.after === voice?.notes && Boolean(voiceHistory?.undo.length);
  const canRedo = voiceHistory?.redo.at(-1)?.before === voice?.notes && Boolean(voiceHistory?.redo.length);

  function editNotes(notes: PianoNote[]) {
    if (!voiceId || !voice || notes === voice.notes ||
      (notes.length === voice.notes.length && notes.every((note, i) => note === voice.notes[i]))) return;
    const before = voice.notes;
    setHistory(current => ({
      ...current,
      [voiceId]: {
        undo: [...(current[voiceId]?.undo.at(-1)?.after === before ? current[voiceId].undo : []), { before, after: notes }].slice(-50),
        redo: [],
      },
    }));
    onChange(replaceVoiceNotes(document, voiceId, notes));
  }

  function restoreNotes(direction: "undo" | "redo") {
    if (!voiceId || !voiceHistory || (direction === "undo" ? !canUndo : !canRedo)) return;
    const edit = voiceHistory[direction].at(-1)!;
    const notes = direction === "undo" ? edit.before : edit.after;
    setHistory(current => ({
      ...current,
      [voiceId]: direction === "undo"
        ? { undo: voiceHistory.undo.slice(0, -1), redo: [...voiceHistory.redo, edit] }
        : { undo: [...voiceHistory.undo, edit], redo: voiceHistory.redo.slice(0, -1) },
    }));
    const ids = new Set(notes.map(note => note.id));
    setSelection(previous => new Set([...previous].filter(id => ids.has(id))));
    onChange(replaceVoiceNotes(document, voiceId, notes));
  }

  function selectNote(note: PianoNote, toggle = false) {
    const next = new Set(toggle ? selection : []);
    if (toggle && next.has(note.id)) next.delete(note.id);
    else next.add(note.id);
    setSelection(next);
    setSelectedId(next.has(note.id) ? note.id : ([...next].at(-1) ?? null));
    setPasteAt(note.startTick);
    setTransposeOffset(0);
    audition(note.pitch, note.velocity, note.channel);
  }

  function onNotePointerDown(e: PointerEvent<HTMLButtonElement>, note: PianoNote) {
    if (pencil && !e.shiftKey && !e.ctrlKey && !e.metaKey) return;
    e.stopPropagation();
    if (!voice || e.button !== 0 || !e.isPrimary || e.shiftKey || e.ctrlKey || e.metaKey) return;
    const resize = e.target instanceof Element && e.target.closest(".piano-note-resize") !== null;
    const ids = selection.has(note.id) ? selection : new Set([note.id]);
    if (!selection.has(note.id)) selectNote(note);
    else audition(note.pitch, note.velocity, note.channel);
    const target = e.currentTarget;
    const pointerId = e.pointerId;
    target.setPointerCapture(pointerId);
    const originX = e.clientX;
    const originY = e.clientY;
    const originScroll = scrollRef.current?.scrollLeft ?? 0;
    session.current?.abort();
    const controller = new AbortController();
    session.current = controller;
    let ticks = 0;
    let semitones = 0;
    const onMove = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const dx = ev.clientX - originX + (scrollRef.current?.scrollLeft ?? 0) - originScroll;
      const step = ev.altKey ? 1 : editStep;
      ticks = Math.round(dx / pxPerTick / step) * step;
      if (resize) ticks = clampPianoDurationDelta(voice.notes, ids, ticks);
      semitones = resize ? 0 : -Math.round((ev.clientY - originY) / ROW_H);
      setDrag({ ids, ticks, semitones, resize });
    };
    const finish = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      controller.abort();
      setDrag(null);
      if (ev.type !== "pointerup" || (!ticks && !semitones)) return;
      if (resize) {
        editNotes(resizePianoNotes(voice.notes, ids, ticks));
        return;
      }
      const moved = movePianoNotes(voice.notes, ids, ticks, semitones);
      editNotes(moved);
      const result = moved.find(item => item.id === note.id);
      if (result && result.pitch !== note.pitch) audition(result.pitch, result.velocity, result.channel);
    };
    const options = { signal: controller.signal };
    target.addEventListener("pointermove", onMove, options);
    target.addEventListener("pointerup", finish, options);
    target.addEventListener("pointercancel", finish, options);
    target.addEventListener("lostpointercapture", finish, options);
  }

  function startStroke(e: PointerEvent<HTMLDivElement>, controller: AbortController, track: ScoreVoice) {
    const target = e.currentTarget;
    const pointerId = e.pointerId;
    const stroke = createPencilStroke(track.notes, editStep);
    let cells: typeof preview = [];
    function paint(event: { clientX: number; clientY: number; pointerId: number }) {
      if (event.pointerId !== pointerId) return;
      const rect = target.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      if (x < 0 || x >= rect.width || y < 0 || y >= rect.height) return;
      const next = stroke({ column: Math.floor(x / (pxPerTick * editStep)), pitch: yToPitch(y) });
      if (!next) return;
      cells = next;
      setPreview(cells);
    }
    function finish(event: globalThis.PointerEvent) {
      if (event.pointerId !== pointerId) return;
      if (event.type === "pointerup") paint(event);
      controller.abort();
      if (event.type !== "pointerup" || !cells.length) return;
      const added = cells.map(({ column, pitch }) => ({
        id: `n-${crypto.randomUUID()}`, startTick: column * editStep, durationTick: editStep, pitch, velocity: 90,
      }));
      editNotes([...track.notes, ...added]);
      setSelection(new Set(added.map(note => note.id)));
      setSelectedId(added[0].id);
      setPasteAt(added[0].startTick);
      setTransposeOffset(0);
      if (added.length === 1) audition(added[0].pitch);
    }
    const options = { signal: controller.signal };
    controller.signal.addEventListener("abort", () => setPreview([]), { once: true });
    target.addEventListener("pointermove", paint, options);
    target.addEventListener("pointerup", finish, options);
    target.addEventListener("pointercancel", finish, options);
    target.addEventListener("lostpointercapture", finish, options);
    paint(e);
  }

  function onGridPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (!voice || e.button !== 0 || !e.isPrimary) return;
    const target = e.currentTarget;
    rollRef.current?.focus({ preventScroll: true });
    const bounds = target.getBoundingClientRect();
    const x = e.clientX - bounds.left;
    const y = e.clientY - bounds.top;
    const extend = e.shiftKey || e.ctrlKey || e.metaKey;
    const pointerId = e.pointerId;
    session.current?.abort();
    const controller = new AbortController();
    session.current = controller;
    target.setPointerCapture(pointerId);
    if (pencil && !extend) {
      e.preventDefault();
      startStroke(e, controller, voice);
      return;
    }
    let box: typeof marquee = null;
    const options = { signal: controller.signal };
    const move = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const bounds = target.getBoundingClientRect();
      const dx = ev.clientX - bounds.left - x;
      const dy = ev.clientY - bounds.top - y;
      if (!box && Math.hypot(dx, dy) < 4) return;
      box = { x: x + Math.min(dx, 0), y: y + Math.min(dy, 0), width: Math.abs(dx), height: Math.abs(dy) };
      setMarquee(box);
    };
    target.addEventListener("pointermove", move, options);
    const finish = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      controller.abort();
      setMarquee(null);
      if (ev.type !== "pointerup") return;
      const next = new Set(extend ? selection : []);
      if (box) {
        for (const note of voice.notes) {
          const top = pitchToY(note.pitch);
          const left = note.startTick * pxPerTick;
          if (left <= box.x + box.width && left + note.durationTick * pxPerTick >= box.x &&
            top <= box.y + box.height && top + ROW_H >= box.y) next.add(note.id);
        }
      }
      setSelection(next);
      setSelectedId([...next].at(-1) ?? null);
      setTransposeOffset(0);
    };
    target.addEventListener("pointerup", finish, options);
    target.addEventListener("pointercancel", finish, options);
    target.addEventListener("lostpointercapture", finish, options);
  }

  function deleteSelected() {
    if (!voice || !selection.size) return;
    const restoreFocus = globalThis.document.activeElement?.classList.contains("piano-note");
    editNotes(voice.notes.filter(note => !selection.has(note.id)));
    setSelectedId(null);
    setSelection(new Set());
    if (restoreFocus) rollRef.current?.focus({ preventScroll: true });
  }

  function bumpDuration(delta: number) {
    if (!voice || !selection.size) return;
    const notes = resizePianoNotes(voice.notes, selection, delta);
    if (notes !== voice.notes) editNotes(notes);
  }

  function setVelocity(value: number, ids = selection) {
    if (!voice || !ids.size || !Number.isFinite(value)) return;
    const velocity = Math.min(127, Math.max(1, Math.round(value)));
    editNotes(voice.notes.map(note => ids.has(note.id) && note.velocity !== velocity ? { ...note, velocity } : note));
  }

  function copySelection() {
    if (!voice || !selection.size) return;
    setClipboard({ notes: voice.notes.filter(note => selection.has(note.id)), ppq: document.ppq });
  }

  function pasteNotes(duplicate = false) {
    if (!voice) return;
    const source = duplicate
      ? { notes: voice.notes.filter(note => selection.has(note.id)), ppq: document.ppq }
      : clipboard;
    if (!source?.notes.length) return;
    const { start, end } = source.notes.reduce((range, note) => ({
      start: Math.min(range.start, note.startTick),
      end: Math.max(range.end, note.startTick + note.durationTick),
    }), { start: Infinity, end: 0 });
    const at = duplicate ? end : pasteAt;
    const ratio = document.ppq / source.ppq;
    const notes = source.notes.map(note => ({
      ...note,
      id: `n-${crypto.randomUUID()}`,
      startTick: at + Math.round((note.startTick - start) * ratio),
      durationTick: Math.max(1, Math.round(note.durationTick * ratio)),
    }));
    editNotes([...voice.notes, ...notes]);
    setSelection(new Set(notes.map(note => note.id)));
    setSelectedId(notes[0].id);
    setPasteAt(at);
  }

  function addSectionAtPlayhead() {
    const startTick = selectedId
      ? (voice?.notes.find((n) => n.id === selectedId)?.startTick ?? 0)
      : 0;
    const id = `sec-${Date.now().toString(36)}`;
    onChange(
      upsertSection(document, {
        id,
        kind: sectionKind,
        startTick,
      }),
    );
  }

  function applyTranspose(semitones: number) {
    if (!voice) return;
    const ids = selection.size ? selection : new Set(voice.notes.map(note => note.id));
    const notes = movePianoNotes(voice.notes, ids, 0, semitones);
    const anchor = voice.notes.findIndex(note => ids.has(note.id));
    if (anchor < 0) return;
    editNotes(notes);
    setTransposeOffset(current => current + notes[anchor].pitch - voice.notes[anchor].pitch);
  }

  function confirmQuantize(apply: boolean) {
    setPendingQuantize(false);
    requestAnimationFrame(() => quantizeButton.current?.focus({ preventScroll: true }));
    if (!apply) return;
    if (arrangementVoiceIds) {
      if (voice) editNotes(quantizePianoNotes(voice.notes, quantizeSelection ? selection : null,
        document.ppq / quantizeDivision, strength / 100, quantizeTarget));
    } else {
      onChange(quantizeScore(document, QUANTIZE_TICKS));
    }
  }

  function addChord() {
    const { doc, error } = upsertChord(document, chordTick, chordSymbol.trim());
    if (error) {
      onError?.(error);
      return;
    }
    onError?.(null);
    onChange(doc);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;
    if (e.defaultPrevented || (target !== e.currentTarget && !target.matches(".piano-note"))) return;
    if (!voice) return;
    const command = e.ctrlKey || e.metaKey;
    if (studio && !command && !e.altKey && (e.key.toLowerCase() === "b" || (pencil && e.key === "Escape"))) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) {
        session.current?.abort();
        setMarquee(null);
        setDrag(null);
        setPencil(!pencil);
      }
      return;
    }
    if (preview.length) {
      // Do not change the score underneath a provisional stroke.
      if (command || e.key.startsWith("Arrow") || e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    if (command) {
      const key = e.key.toLowerCase();
      if (!["a", "c", "x", "v", "d", "z", "y"].includes(key)) return;
      e.preventDefault();
      if (key === "a") {
        setSelection(new Set(voice.notes.map(note => note.id)));
        setSelectedId(voice.notes[0]?.id ?? null);
      } else if (key === "c" || key === "x") {
        copySelection();
        if (key === "x") deleteSelected();
      } else if (key === "v") pasteNotes();
      else if (key === "d") pasteNotes(true);
      else restoreNotes(key === "y" || e.shiftKey ? "redo" : "undo");
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      deleteSelected();
      return;
    }
    const ticks = (e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0) *
      (e.shiftKey ? document.ppq : editStep);
    const pitch = (e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0) * (e.shiftKey ? 12 : 1);
    if (!ticks && !pitch) return;
    e.preventDefault();
    if (!selection.size && target.dataset.noteId) {
      const note = voice.notes.find(note => note.id === target.dataset.noteId);
      if (note) selectNote(note);
      return;
    }
    if (!selection.size) return;
    if (e.altKey && ticks) bumpDuration(ticks);
    else editNotes(movePianoNotes(voice.notes, selection, ticks, pitch));
  }

  return (
    <div
      ref={rollRef}
      inert={saving || undefined}
      className={`piano-roll${arrangementVoiceIds ? " studio-piano-roll" : ""}${!coarsePointer ? " piano-roll-desktop-rows" : ""}${useCompactRows ? " piano-roll-compact-rows" : ""}`}
      style={{ "--piano-note-hit-height": `${ROW_H}px` } as CSSProperties}
      tabIndex={0}
      onKeyDown={onKeyDown}
      role="application"
      aria-label={t(pencil ? "production.midi.pencilHint" : "score.pianoHint")}
    >
      <div className="piano-toolbar">
        <div className="piano-toolbar-main">
          {!arrangementVoiceIds && <label className="piano-voice-picker">
            {t("score.voice")}
            <select
              value={voiceId ?? ""}
              onChange={(e) => {
                setVoiceId(e.target.value || null);
                setSelectedId(null);
                setTransposeOffset(0);
              }}
            >
              {document.voices.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name} ({v.abcVoice ?? v.role})
                </option>
              ))}
            </select>
          </label>}
          {arrangementVoiceIds && (
            <div className="piano-note-tools" role="group" aria-label={t("production.midi.editTools")}>
              <button type="button" className="btn" disabled={!canUndo} onClick={() => restoreNotes("undo")}>{t("production.midi.undo")}</button>
              <button type="button" className="btn" disabled={!canRedo} onClick={() => restoreNotes("redo")}>{t("production.midi.redo")}</button>
              <button type="button" className="btn" disabled={!selection.size} onClick={copySelection}>{t("production.midi.copy")}</button>
              <button type="button" className="btn" disabled={!clipboard} onClick={() => pasteNotes()}>{t("production.midi.paste")}</button>
              {clipboard && <label>{t("production.midi.pasteAt")}
                <input className="piano-paste-position" type="number" min={0} step={editStep} value={pasteAt}
                  onChange={event => setPasteAt(Math.max(0, Math.round(Number(event.target.value))))} />
              </label>}
              <button type="button" className="btn" disabled={!selection.size} onClick={() => pasteNotes(true)}>{t("production.midi.duplicate")}</button>
              <button type="button" className="btn" aria-pressed={showVelocity} onClick={() => setShowVelocity(value => !value)}>{t("score.velocity")}</button>
              <button type="button" className="btn" aria-pressed={showControllers} onClick={() => setShowControllers(value => !value)}>{t("production.midi.controllerLane")}</button>
              <div className="piano-zoom-controls" role="group" aria-label={t("production.midi.zoom")}>
                <button type="button" className="btn" aria-label={t("production.midi.zoomOut")} title={t("production.midi.zoomOut")}
                  disabled={zoom === ZOOM_LEVELS[0]} onClick={() => changeZoom(ZOOM_LEVELS[ZOOM_LEVELS.indexOf(zoom) - 1])}>−</button>
                <select aria-label={t("production.midi.zoom")} value={zoom} onChange={event => changeZoom(Number(event.target.value))}>
                  {ZOOM_LEVELS.map(factor => <option key={factor} value={factor}>{factor * 100} %</option>)}
                </select>
                <button type="button" className="btn" aria-label={t("production.midi.zoomIn")} title={t("production.midi.zoomIn")}
                  disabled={zoom === ZOOM_LEVELS.at(-1)} onClick={() => changeZoom(ZOOM_LEVELS[ZOOM_LEVELS.indexOf(zoom) + 1])}>+</button>
              </div>
              <label className="piano-grid-control" title={t("production.midi.gridHelp")}>
                {t("production.midi.grid")}
                <select value={division} onChange={event => setDivision(Number(event.target.value))}>
                  {GRID_DIVISIONS.map(value => <option value={value} key={value}>1/{value * 4}</option>)}
                </select>
              </label>
              <label className="piano-meter-control">{t("production.midi.meter")}
                <select aria-label={t("production.midi.meter")} value={`${meter.numerator}/${meter.denominator}`} onChange={event => {
                  const [numerator, denominator] = event.target.value.split("/").map(Number);
                  onChange(updateScoreMeter(document, numerator, denominator));
                }}>
                  {[...new Set([...COMMON_METERS, `${meter.numerator}/${meter.denominator}`])].map(signature =>
                    <option key={signature} value={signature}>{signature}</option>)}
                </select>
              </label>
              {arrangementVoiceIds.length > 1 && <details className="piano-reference-picker">
                <summary>{t("production.midi.references")}</summary>
                <div>{document.voices.filter(v => v.id !== voiceId && arrangementVoiceIds.includes(v.id)).map(v => (
                  <label key={v.id}>
                    <input type="checkbox" checked={referenceIds.includes(v.id)} onChange={event => {
                      const enabled = event.target.checked;
                      setReferenceIds(ids => enabled ? [...ids, v.id] : ids.filter(id => id !== v.id));
                    }} />
                    {v.name}
                  </label>
                ))}</div>
              </details>}
            </div>
          )}
          {studio && <div className="piano-note-tools piano-drawing-tools" role="group" aria-label={t("production.midi.drawing")}>
            <button type="button" className="btn piano-pencil" aria-pressed={pencil} aria-keyshortcuts="B"
              title={t("production.midi.pencilHint")} onClick={() => {
                setPencil(!pencil);
                rollRef.current?.focus({ preventScroll: true });
              }}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 21l5-1L21 7l-4-4L4 16zM14 6l4 4" />
              </svg>
              {t("production.midi.pencil")}
            </button>
            <label title={t("production.midi.verticalHint")}>{t("production.midi.rows")}
              <select aria-label={t("production.midi.verticalZoom")} value={rowSize}
                onChange={event => changeRowSize(Number(event.target.value))}>
                {rowSizes.map(size => <option key={size} value={size}>{size ? `${size} px` : "Auto"}</option>)}
              </select>
            </label>
            <label title={t("production.midi.scaleHint")}>{t("production.midi.scale")}
              <select aria-label={t("production.midi.scale")} value={scale} onChange={event => setScale(event.target.value)}>
                <option value="off">{t("production.midi.noScale")}</option>
                <option value="project">{t("production.midi.scoreScale", {
                  tonic: key.tonic, mode: t(key.mode === "minor" ? "production.midi.minor" : "production.midi.major"),
                })}</option>
                {(["major", "minor"] as const).map(mode => {
                  const label = t(mode === "minor" ? "production.midi.minor" : "production.midi.major");
                  return <optgroup key={mode} label={label}>
                    {TONICS.map(tonic => <option key={tonic} value={tonic + "/" + mode}>{tonic} {label}</option>)}
                  </optgroup>;
                })}
              </select>
            </label>
          </div>}
          {(studio || selectedNote || (voice?.notes.length ?? 0) > 0) && (
            <div className="piano-note-tools" role="group" aria-label={t("score.piano.noteTools")}>
              {(studio || selectedNote) && (
                <>
                  <button type="button" className="btn" disabled={!selection.size} onClick={deleteSelected}>
                    {t("score.noteDelete")}
                  </button>
                  <button type="button" className="btn" disabled={!selection.size} onClick={() => bumpDuration(editStep)}>
                    {t("score.noteLonger")}
                  </button>
                  <button type="button" className="btn" disabled={!selection.size} onClick={() => bumpDuration(-editStep)}>
                    {t("score.noteShorter")}
                  </button>
                </>
              )}
              {(studio || (voice?.notes.length ?? 0) > 0) && (
                <>
                  {!arrangementVoiceIds && <>
                  <div className="piano-transpose-tool" role="group" aria-label={t("score.transposeHint")}>
                    <div className="piano-transpose-stepper">
                      <button
                        type="button"
                        className="btn piano-transpose-step"
                        onClick={() => applyTranspose(1)}
                        aria-label={t("score.transposeUp")}
                        title={t("score.transposeUp")}
                      >
                        <span aria-hidden="true">+</span>
                      </button>
                      <button
                        type="button"
                        className="btn piano-transpose-step"
                        onClick={() => applyTranspose(-1)}
                        aria-label={t("score.transposeDown")}
                        title={t("score.transposeDown")}
                      >
                        <span aria-hidden="true">−</span>
                      </button>
                    </div>
                    <output className="piano-transpose-readout" aria-live="polite">
                      {t("score.transposeAmount", {
                        amount: `${transposeOffset > 0 ? "+" : ""}${transposeOffset}`,
                      })}
                    </output>
                  </div>
                  <button type="button" className="btn" onClick={() => applyTranspose(12)}>
                    {t("score.transposeOctUp")}
                  </button>
                  <button type="button" className="btn" onClick={() => applyTranspose(-12)}>
                    {t("score.transposeOctDown")}
                  </button>
                  </>}
                  <button ref={quantizeButton} type="button" disabled={!voice?.notes.length} className="btn" onClick={() => {
                    setQuantizeDivision(division);
                    setQuantizeSelection(selection.size > 0);
                    setPendingQuantize(true);
                  }}>
                    {t("score.quantize")}
                  </button>
                </>
              )}
            </div>
          )}
          <span className="hint">{pencil ? t("production.midi.pencilHint") : t("score.pianoHint") + (studio ? " · " + t("production.midi.gridHelp") : "")}</span>
        </div>

        {!arrangementVoiceIds && <details className="piano-advanced-settings">
          <summary>{t("score.piano.settings")}</summary>
          <div className="piano-advanced-grid">
            {voiceId && (
              <label>
                {t("score.abcRole")}
                <select
                  value={voice?.abcVoice ?? (voice?.role === "vocal" || voice?.role === "melody" ? "Vocal" : "Ins")}
                  onChange={(e) =>
                    onChange(
                      setVoiceAbcRole(
                        document,
                        voiceId,
                        e.target.value as AbcVoiceTarget,
                        e.target.value === "Vocal" ? "vocal" : "other",
                      ),
                    )
                  }
                >
                  <option value="Vocal">Vocal</option>
                  <option value="Ins">Ins</option>
                </select>
              </label>
            )}
            <label>
              {t("score.tempo")}
              <input
                type="number"
                min={40}
                max={220}
                value={tempo}
                onChange={(e) =>
                  onChange(updateScoreTempo(document, Number(e.target.value) || 120))
                }
              />
            </label>
            <label>
              {t("score.key")}
              <select
                value={key.tonic}
                onChange={(e) =>
                  onChange(updateScoreKey(document, e.target.value, key.mode))
                }
              >
                {TONICS.map((tonic) => (
                  <option key={tonic} value={tonic}>
                    {tonic}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("score.mode")}
              <select
                value={key.mode}
                onChange={(e) =>
                  onChange(updateScoreKey(document, key.tonic, e.target.value as ModeName))
                }
              >
                <option value="major">major</option>
                <option value="minor">minor</option>
              </select>
            </label>
            <label>
              {t("score.meterNum")}
              <input
                type="number"
                min={1}
                max={16}
                value={meter.numerator}
                onChange={(e) =>
                  onChange(
                    updateScoreMeter(
                      document,
                      Number(e.target.value) || 4,
                      meter.denominator,
                    ),
                  )
                }
              />
            </label>
            <label>
              {t("score.meterDen")}
              <select
                value={meter.denominator}
                onChange={(e) =>
                  onChange(
                    updateScoreMeter(
                      document,
                      meter.numerator,
                      Number(e.target.value) || 4,
                    ),
                  )
                }
              >
                {[1, 2, 4, 8, 16].map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("score.velocity")}
              <input
                type="number"
                min={1}
                max={127}
                disabled={!selectedNote}
                value={selectedNote?.velocity ?? 90}
                onChange={(e) => {
                  setVelocity(Number(e.target.value));
                }}
              />
            </label>
            <label>
              {t("score.section")}
              <select
                value={sectionKind}
                onChange={(e) => setSectionKind(e.target.value as SectionKind)}
              >
                {SECTION_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="btn" onClick={addSectionAtPlayhead}>
              {t("score.sectionAdd")}
            </button>
          </div>
        </details>}
      </div>

      {pendingQuantize && (
        <div className="banner warn" onKeyDown={event => {
          if (event.key === "Escape") {
            event.stopPropagation();
            confirmQuantize(false);
          }
        }}>
          <span>{arrangementVoiceIds ? t("production.midi.quantizeSettings") : t("score.quantizeAsk")}</span>
          {arrangementVoiceIds && <div className="piano-quantize-fields">
            <label>{t("production.midi.division")}
              <select autoFocus aria-label={t("production.midi.division")} value={quantizeDivision} onChange={e => setQuantizeDivision(Number(e.target.value))}>
                {GRID_DIVISIONS.map(value => <option value={value} key={value}>1/{value * 4}</option>)}
              </select>
            </label>
            <label>{t("production.midi.strength")}
              <input type="number" min={0} max={100} value={strength}
                onChange={e => setStrength(Math.max(0, Math.min(100, Number(e.target.value))))} />
            </label>
            <label>{t("production.midi.quantizeScope")}
              <select aria-label={t("production.midi.quantizeScope")} value={quantizeSelection ? "selected" : "voice"} onChange={e => setQuantizeSelection(e.target.value === "selected")}>
                <option value="voice">{t("production.midi.activeVoice")}</option>
                <option value="selected" disabled={!selection.size}>{t("production.midi.selectedNotes", { count: selection.size })}</option>
              </select>
            </label>
            <label>{t("production.midi.quantizePositions")}
              <select aria-label={t("production.midi.quantizePositions")} value={quantizeTarget} onChange={e => setQuantizeTarget(e.target.value as typeof quantizeTarget)}>
                <option value="start">{t("production.midi.quantizeStart")}</option>
                <option value="end">{t("production.midi.quantizeEnd")}</option>
                <option value="both">{t("production.midi.quantizeBoth")}</option>
              </select>
            </label>
          </div>}
          <div className="btn-row">
            <button
              type="button"
              className="btn primary"
              disabled={quantizeSelection && !selection.size}
              onClick={() => confirmQuantize(true)}
            >
              {t("score.quantizeYes")}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => confirmQuantize(false)}
            >
              {t("score.quantizeNo")}
            </button>
          </div>
        </div>
      )}

      {!arrangementVoiceIds && <details className="piano-advanced-settings piano-chord-settings">
        <summary>{t("score.piano.chords")}</summary>
        <div className="chord-editor">
          <label>
            {t("score.chordTick")}
            <input
              type="number"
              min={0}
              step={120}
              value={chordTick}
              onChange={(e) => setChordTick(Math.max(0, Number(e.target.value) || 0))}
            />
          </label>
          <label>
            {t("score.chordSymbol")}
            <input
              type="text"
              value={chordSymbol}
              onChange={(e) => setChordSymbol(e.target.value)}
            />
          </label>
          <button type="button" className="btn" onClick={addChord}>
            {t("score.chordAdd")}
          </button>
        </div>

        {document.chordEvents.length > 0 && (
          <ul className="section-list chord-list">
            {document.chordEvents.map((c) => (
              <li key={`ch-${c.tick}`}>
                <span>
                  {c.symbol} @ {c.tick}
                </span>
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => onChange(removeChord(document, c.tick))}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
      </details>}

      {!arrangementVoiceIds && document.sections.length > 0 && (
        <ul className="section-list">
          {document.sections.map((s) => (
            <li key={s.id}>
              <span>
                %{s.kind} @ {s.startTick}
              </span>
              <button
                type="button"
                className="btn ghost"
                onClick={() => onChange(removeSection(document, s.id))}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {referenceVoices.length > 0 && <div className="piano-reference-legend">
        {t("production.midi.referenceLegend", { names: referenceVoices.map(v => v.name).join(", ") })}
      </div>}

      <div ref={scrollRef} className="piano-scroll">
        <div
          className="piano-grid-frame"
          style={{
            width: PIANO_KEYBOARD_WIDTH + width,
            height: PIANO_RULER_HEIGHT + height,
            gridTemplateColumns: `${PIANO_KEYBOARD_WIDTH}px ${width}px`,
            gridTemplateRows: `${PIANO_RULER_HEIGHT}px ${height}px`,
          }}
        >
          <div className="piano-keyboard-ruler" aria-hidden="true" />
          <div className="piano-ruler" aria-hidden="true">
            {visibleMeasures.map(measure => (
              <div
                key={measure.bar}
                className="piano-measure-marker"
                style={{ left: measure.left, width: measure.width }}
              >
                <span>{measure.bar}</span>
                {measure.beats.map(beat => (
                  <i
                    key={beat}
                    className="piano-measure-beat"
                    style={{ left: beat }}
                  />
                ))}
              </div>
            ))}
          </div>
          <div className="piano-keyboard" role="group" aria-label={t("score.piano.keyboardAria")}>
            {Array.from({ length: pitchBounds.max - pitchBounds.min + 1 }, (_, i) => {
              const pitch = pitchBounds.max - i;
              const black = [1, 3, 6, 8, 10].includes(pitch % 12);
              const pitchName = midiPitchName(pitch, flats);
              const rowDegree = degree(pitch);
              const scaleLabel = rowDegree === "root" ? t("production.midi.root")
                : rowDegree === "in" ? t("production.midi.inScale") : "";
              return (
                <button
                  type="button"
                  key={pitch}
                  data-scale={rowDegree}
                  className={`piano-key ${black ? "black" : "white"} ${pitch % 12 === 0 ? "octave" : ""}`}
                  style={{ height: ROW_H, minHeight: ROW_H, flex: `0 0 ${ROW_H}px` }}
                  aria-label={t("score.piano.keyAria", { pitchName }) + (scaleLabel ? " · " + scaleLabel : "")}
                  onClick={(event) => {
                    event.stopPropagation();
                    audition(pitch);
                  }}
                >
                  {(pitch % 12 === 0 || rowDegree === "root" || (studio && ROW_H >= 18)) && <span>{pitchName}</span>}
                </button>
              );
            })}
          </div>
          <div
            ref={gridRef}
            className={pencil ? "piano-grid is-drawing" : "piano-grid"}
            style={{ width, height }}
            onClick={onCanvasClick}
            onPointerDown={onGridPointerDown}
          >
          {Array.from({ length: pitchBounds.max - pitchBounds.min + 1 }, (_, i) => {
            const pitch = pitchBounds.max - i;
            const black = [1, 3, 6, 8, 10].includes(pitch % 12);
            return (
              <div
                key={pitch}
                data-scale={degree(pitch)}
                className={`piano-row ${black ? "black" : ""} ${pitch % 12 === 0 ? "octave" : ""}`}
                style={{ top: i * ROW_H, height: ROW_H }}
              />
            );
          })}
          {studio && editStep * pxPerTick >= 6 && (
            <span className="piano-snap-lines" aria-hidden="true"
              style={{ backgroundSize: (editStep * pxPerTick) + "px 100%" }} />
          )}
          {visibleMeasures.flatMap(measure => [
            <div key={`bar-${measure.bar}`} className="piano-bar-line" style={{ left: measure.left }} />,
            ...measure.beats.map(beat => (
              <div key={`beat-${measure.bar}-${beat}`} className="piano-beat-line" style={{ left: measure.left + beat }} />
            )),
          ])}
          {visibleSections.map((s) => (
            <div
              key={s.id}
              className="section-marker"
              style={{ left: s.startTick * pxPerTick }}
              title={`% ${s.kind}`}
            />
          ))}
          {visibleReferences.map(note => (
            <span key={note.id} className="piano-reference-note" aria-hidden="true" style={{
              left: note.startTick * pxPerTick,
              top: pitchToY(note.pitch),
              width: Math.max(6, note.durationTick * pxPerTick),
              height: ROW_H,
            }} />
          ))}
          {arrangementVoiceIds && <span ref={playhead} className="piano-playhead" aria-hidden="true" />}
          {marquee && <span className="piano-selection-box" aria-hidden="true"
            style={{ left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height }} />}
          {preview.map(({ column, pitch }) => (
            <span className="piano-draft" key={column * 128 + pitch} aria-hidden="true" style={{
              left: column * editStep * pxPerTick, width: editStep * pxPerTick,
              top: pitchToY(pitch), height: ROW_H,
            }} />
          ))}
          {visibleNotes.map((n) => {
            const selected = selection.has(n.id);
            const moving = drag?.ids.has(n.id) ? drag : null;
            const pitchName = midiPitchName(n.pitch, flats);
            return (
              <button
                type="button"
                key={n.id}
                data-note-id={n.id}
                data-piano-note-id={n.id}
                className={selected ? "piano-note selected" : "piano-note"}
                aria-label={t("score.piano.noteAria", {
                  pitchName,
                  startTick: n.startTick,
                  durationTick: n.durationTick,
                })}
                aria-pressed={selected}
                style={{
                  left: Math.max(0, (n.startTick + (moving && !moving.resize ? moving.ticks : 0)) * pxPerTick),
                  top: pitchToY(n.pitch + (moving?.semitones ?? 0)) - (noteHitHeightPx - ROW_H) / 2,
                  width: Math.max(coarsePointer ? 44 : 6, (n.durationTick + (moving?.resize ? moving.ticks : 0)) * pxPerTick),
                  height: noteHitHeightPx,
                  opacity: 0.55 + (n.velocity / 127) * 0.45,
                }}
                onFocus={() => handleNoteFocus(n.id)}
                onPointerDown={(e) =>
                  onNotePointerDown(e, n)
                }
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (!event.repeat) selectNote(n, event.shiftKey || event.ctrlKey || event.metaKey);
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  if (e.detail === 0 || e.shiftKey || e.ctrlKey || e.metaKey) selectNote(n, e.shiftKey || e.ctrlKey || e.metaKey);
                }}
              >
                <span className="piano-note-resize" title={t("production.midi.resizeNote")} aria-hidden="true" />
              </button>
            );
          })}
          </div>
        </div>
      </div>
      {arrangementVoiceIds && showVelocity && <div className="piano-velocity">
        <label>{t("production.midi.selectionVelocity")}
          <input type="number" min={1} max={127} disabled={!selection.size}
            value={selectedNote?.velocity ?? ""}
            onChange={event => { if (event.target.value) setVelocity(Number(event.target.value)); }} />
        </label>
        <div ref={velocityViewport} className="piano-velocity-scroll" role="group" aria-label={t("score.velocity")}>
          <div className="piano-velocity-track" style={{ width }}>
            {visibleNotes.map(note => <button key={note.id} type="button"
              className="piano-velocity-bar" aria-pressed={selection.has(note.id)}
              aria-label={t("production.midi.velocityNote", { pitch: midiPitchName(note.pitch, flats), tick: note.startTick, value: note.velocity })}
              style={{ left: note.startTick * pxPerTick, height: `${Math.max(14, note.velocity / 127 * 100)}%` }}
              onPointerDown={event => {
                if (!event.isPrimary || event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey) return;
                const bar = event.currentTarget;
                const id = event.pointerId;
                const origin = event.clientY;
                const trackHeight = bar.parentElement?.clientHeight || 42;
                bar.setPointerCapture(id);
                session.current?.abort();
                const controller = new AbortController();
                session.current = controller;
                const options = { signal: controller.signal };
                const moved = (pointer: globalThis.PointerEvent) => {
                  if (pointer.pointerId !== id || pointer.type !== "pointerup") {
                    if (pointer.pointerId === id) controller.abort();
                    return;
                  }
                  controller.abort();
                  const delta = origin - pointer.clientY;
                  if (Math.abs(delta) >= 3) setVelocity(note.velocity + delta * 127 / trackHeight,
                    selection.has(note.id) ? selection : new Set([note.id]));
                };
                bar.addEventListener("pointerup", moved, options);
                bar.addEventListener("pointercancel", moved, options);
                bar.addEventListener("lostpointercapture", moved, options);
              }}
              onClick={event => selectNote(note, event.shiftKey || event.ctrlKey || event.metaKey)}
              onKeyDown={event => {
                if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                event.preventDefault();
                setVelocity(note.velocity + (event.key === "ArrowUp" ? 1 : -1) * (event.shiftKey ? 10 : 1), new Set([note.id]));
              }} />)}
          </div>
        </div>
      </div>}
      {arrangementVoiceIds && showControllers && voice && <PianoControllerLane key={voice.id}
        events={voice.midiControllers ?? []} scroll={controllerViewport} left={hScroll.left}
        visibleWidth={hScroll.width} width={width} pxPerTick={pxPerTick} pasteAt={pasteAt}
        onChange={events => onChange(replaceVoiceControllers(document, voice.id, events))} />}
    </div>
  );
}

declare global {
  interface Window {
    __captureForcePianoQuantize?: () => void;
  }
}
