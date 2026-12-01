import { INTERNAL_PPQ, SECTION_KINDS } from "../constants.js";

export type ScoreSource = "midi" | "abc" | "generated" | "manual";

export type ScoreVoiceRole =
  | "vocal"
  | "melody"
  | "harmony"
  | "bass"
  | "accompaniment"
  | "other";

/**
 * Target ABC voice. YuE2 dialect uses Vocal/Ins; SheetSage N-voice ABC may add others (#340).
 * Extra names stay on the ScoreDocument for Partition / piano roll.
 */
export type AbcVoiceTarget = string;

export type ModeName = "major" | "minor";

export type SectionKind = (typeof SECTION_KINDS)[number];

export type TempoEvent = {
  tick: number;
  /** Integer BPM for a quarter note; must be > 0. */
  quarterBpm: number;
};

export type TimeSignatureEvent = {
  tick: number;
  numerator: number;
  denominator: number;
};

export type KeySignatureEvent = {
  tick: number;
  tonic: string;
  mode: ModeName;
};

export type SongSection = {
  id: string;
  kind: SectionKind;
  startTick: number;
};

export type ChordEvent = {
  tick: number;
  symbol: string;
};

export type LyricAnchor = {
  id: string;
  sectionId: string | null;
  lineIndex: number;
  syllable: string | null;
  noteIds: string[];
};

export type NoteEvent = {
  id: string;
  startTick: number;
  durationTick: number;
  /** MIDI pitch 0..127. */
  pitch: number;
  velocity: number;
  /** Zero-based MIDI channel, when captured from MIDI. */
  channel?: number;
  tieStart?: boolean;
  tieEnd?: boolean;
};

export type MidiControllerEvent = {
  id: string;
  tick: number;
  /** Zero-based MIDI channel. */
  channel: number;
  kind: "modulation" | "sustain" | "pitchBend";
  /** CC range 0–127, pitch bend range 0–16383 (8192 at rest). */
  value: number;
};

/** VST3 instrument assigned to a score voice and rendered through MIDI. */
export type ScoreVst3Instrument = {
  pluginPath: string;
  pluginName: string;
  parameters: Record<string, number>;
  stateB64?: string;
};

export type ScoreVoice = {
  id: string;
  name: string;
  role: ScoreVoiceRole;
  notes: NoteEvent[];
  midiControllers?: MidiControllerEvent[];
  /** Explicit Ins/Vocal (or extra ABC name) for export (§7.6, #340). */
  abcVoice?: AbcVoiceTarget;
  /** Audio arrangement track this editable transcription came from. */
  audioSourceTrackId?: string;
  /** Optional offline VST3 instrument assignment. */
  vst3Instrument?: ScoreVst3Instrument;
  /** Built-in program used by the Studio transport for generated MIDI parts. */
  instrumentProgram?: "piano" | "epiano" | "organ" | "bass" | "strings" | "lead" | "pad" | "pluck" | "drums";
};

export type ScoreDocument = {
  id: string;
  version: number;
  ppq: typeof INTERNAL_PPQ;
  tempoMap: TempoEvent[];
  timeSignatures: TimeSignatureEvent[];
  keySignatures: KeySignatureEvent[];
  sections: SongSection[];
  voices: ScoreVoice[];
  chordEvents: ChordEvent[];
  lyricAnchors: LyricAnchor[];
  source: ScoreSource;
  sourceFileHash?: string;
  /** Parent score version this branch was forked from (§12.2). */
  parentScoreId?: string | null;
  /** User-facing branch label (e.g. score-v1 / alternate-bridge). */
  branchName?: string | null;
  /** Last applied extraction; prior score stays as an immutable undo version. */
  noteExtraction?: {
    trackId: string;
    mode: "voice" | "bass" | "polyphonic";
    sensitivity: "conservative" | "balanced" | "detailed";
    minimumPitch: number;
    maximumPitch: number;
    minimumNoteMs: number;
    previousScoreId: string | null;
    /** Arrangement MIDI lane created from this extraction, when converted in Studio. */
    arrangementTrackId?: string;
    arrangementSourceTrackId?: string;
  };
};

export type CotProfile = "full" | "melody" | "off";

export type AbcExportOptions = {
  cot: CotProfile;
  /**
   * When true with cot=melody, replace Ins with multi-measure rests (Z).
   * Matches « mélodie vocale seule » (§7.3).
   */
  vocalOnly?: boolean;
  title?: string;
};
