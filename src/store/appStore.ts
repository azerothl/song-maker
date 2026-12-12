import { create } from "zustand";
import { api } from "../lib/api";
import type { ScoreDocument } from "../lib/score";
import type { PlaybackView } from "../components/AudioPlayer";
import type {
  AppSettings,
  FormInput,
  GenerationSummary,
  HealthSnapshot,
  JobStatus,
  LibraryRow,
  MixDoc,
  PlaybackSources,
  ProjectDoc,
  Screen,
} from "../lib/types";
import type { ProfilesState } from "../lib/profilesTypes";

export type ProjectDestination = "studio" | "create";

type AppStore = {
  screen: Screen;
  projectDestination: ProjectDestination;
  setScreen: (s: Screen, destination?: ProjectDestination) => void;
  settingsInitialPage: "home" | "model" | "lora" | "separation";
  settingsModelSection: "lego" | "ace_step" | null;
  openModelSettings: (section?: "lego" | "ace_step") => void;
  openLoraSettings: () => void;
  openSeparationSettings: () => void;
  health: HealthSnapshot | null;
  settings: AppSettings | null;
  job: JobStatus | null;
  projects: LibraryRow[];
  project: ProjectDoc | null;
  form: FormInput;
  mix: MixDoc | null;
  playerMixPreview: MixDoc | null;
  generations: GenerationSummary[];
  scoreAbc: string | null;
  scoreDocument: ScoreDocument | null;
  scorePreviewDocument: ScoreDocument | null;
  scoreOpen: boolean;
  error: string | null;
  audioPath: string | null;
  playbackSources: PlaybackSources | null;
  playback: PlaybackView | null;
  playerSelection: {
    trackKey: string;
    projectId: string;
    sources: PlaybackSources;
  } | null;
  /** Song screen export / long operations — blocks profile switch (#201). */
  profileOperationBusy: boolean;
  setProfileOperationBusy: (busy: boolean) => void;
  profilesState: ProfilesState | null;
  refreshProfiles: () => Promise<void>;
  refreshHealth: () => Promise<void>;
  refreshSettings: () => Promise<void>;
  refreshJob: () => Promise<void>;
  forgetProject: (id: string) => void;
  refreshLibrary: (q?: string) => Promise<void>;
  openProject: (id: string, options?: { preserveForm?: boolean; destination?: ProjectDestination }) => Promise<void>;
  setForm: (patch: Partial<FormInput>) => void;
  setMix: (mix: MixDoc | null) => void;
  setPlayerMixPreview: (mix: MixDoc | null) => void;
  setPlayback: (playback: PlaybackView | null) => void;
  setPlayerSelection: (selection: AppStore["playerSelection"]) => void;
  setScoreDocument: (doc: ScoreDocument | null) => void;
  setScorePreviewDocument: (doc: ScoreDocument | null) => void;
  setError: (e: string | null) => void;
  setScoreOpen: (v: boolean) => void;
};

const emptyForm = (): FormInput => ({
  title: "",
  style: "",
  lyrics: "",
  cot: "full",
  singingLanguage: null,
  tempoBpm: null,
  key: null,
  meter: null,
  seed: null,
  targetDurationSec: 180,
  preferFullLyrics: true,
  instrumentalMode: false,
  continuationGenerationId: null,
});

function emptyProject() {
  return {
    project: null,
    form: emptyForm(),
    mix: null,
    playerMixPreview: null,
    generations: [],
    scoreAbc: null,
    scoreDocument: null,
    scorePreviewDocument: null,
    scoreOpen: false,
    error: null,
    audioPath: null,
    playbackSources: null,
    playback: null,
    playerSelection: null,
  };
}

function normalizeDurationSec(raw: number | null | undefined): number {
  const fallback = 180;
  if (raw == null || !Number.isFinite(raw)) return fallback;
  const clamped = Math.min(360, Math.max(30, Math.round(raw)));
  return Math.round(clamped / 30) * 30;
}
function asScoreDocument(raw: unknown): ScoreDocument | null {
  if (!raw || typeof raw !== "object") return null;
  const doc = raw as ScoreDocument;
  if (!Array.isArray(doc.voices) || !Array.isArray(doc.tempoMap)) return null;
  return doc;
}

export const useAppStore = create<AppStore>((set, get) => ({
  screen: "splash",
  projectDestination: "studio",
  setScreen: (screen, projectDestination = "studio") =>
    set({ screen, projectDestination, settingsInitialPage: "home", settingsModelSection: null }),
  settingsInitialPage: "home",
  settingsModelSection: null,
  openModelSettings: (section) => set({ screen: "settings", settingsInitialPage: "model", settingsModelSection: section ?? null }),
  openLoraSettings: () => set({ screen: "settings", settingsInitialPage: "lora", settingsModelSection: null }),
  openSeparationSettings: () => set({ screen: "settings", settingsInitialPage: "separation", settingsModelSection: null }),
  health: null,
  settings: null,
  job: null,
  projects: [],
  ...emptyProject(),
  profileOperationBusy: false,
  setProfileOperationBusy: (profileOperationBusy) =>
    set({ profileOperationBusy }),
  profilesState: null,
  refreshProfiles: async () => {
    try {
      const profilesState = await api.getProfilesState();
      const previous = get().profilesState?.activeProfileId;
      if (previous && previous !== profilesState.activeProfileId) {
        set({ profilesState, ...emptyProject(), projects: [] });
      } else {
        set({ profilesState });
      }
    } catch (e) {
      set({ error: String(e) });
    }
  },

  refreshHealth: async () => {
    try {
      const health = await api.getHealth();
      set({ health });
    } catch (e) {
      set({ error: String(e) });
    }
  },
  refreshSettings: async () => {
    const settings = await api.getSettings();
    set({ settings });
  },
  refreshJob: async () => {
    const job = await api.getJobStatus();
    set({ job });
  },
  forgetProject: (id) => {
    const { project, playerSelection } = get();
    if (project?.id === id) set(emptyProject());
    else if (playerSelection?.projectId === id) set({ playerSelection: null });
  },
  refreshLibrary: async (q) => {
    const projects = await api.listProjects(q);
    set({ projects });
  },
  openProject: async (id, options) => {
    const currentScreen = get().screen;
    const currentProjectId = get().project?.id;
    const destinationScreen = options?.destination ??
      (currentScreen === "create" ? "create" : "studio");
    const project = await api.openProject(id);
    const mix = await api.loadMix(id);
    const generations = await api.listGenerations(id);
    let scoreAbc: string | null = null;
    if (project.activeGenerationId) {
      scoreAbc = await api.readScoreAbc(id, project.activeGenerationId);
    }
    let scoreDocument: ScoreDocument | null = null;
    try {
      scoreDocument = asScoreDocument(await api.loadScore(id));
    } catch {
      scoreDocument = null;
    }
    let audioPath: string | null = null;
    let playbackSources: PlaybackSources | null = null;
    try {
      playbackSources = await api.playbackSources(id);
      audioPath = playbackSources.generationWav ?? null;
    } catch {
      try {
        audioPath = await api.renderPreview(id);
      } catch {
        audioPath = null;
      }
      playbackSources = null;
    }
    const form = options?.preserveForm
      ? get().form
      : {
          title: project.title,
          style: project.style,
          lyrics: project.lyrics,
          cot: project.cot,
          singingLanguage: project.singingLanguage ?? null,
          tempoBpm: project.tempoBpm ?? null,
          key: project.key ?? null,
          meter: project.meter ?? null,
          seed: null,
          targetDurationSec: normalizeDurationSec(project.targetDurationSec),
          preferFullLyrics: project.preferFullLyrics ?? true,
          instrumentalMode: project.instrumentalMode ?? false,
          continuationGenerationId: null,
        };
    set({
      project,
      mix,
      playerMixPreview: null,
      generations,
      scoreAbc,
      scoreDocument,
      scorePreviewDocument: null,
      audioPath,
      playbackSources,
      playerSelection: currentProjectId === id ? get().playerSelection : null,
      playback: null,
      form,
      screen: destinationScreen,
      error: null,
    });
  },
  setForm: (patch) => set({ form: { ...get().form, ...patch } }),
  setMix: (mix) => set({ mix }),
  setPlayerMixPreview: (playerMixPreview) => set({ playerMixPreview }),
  setPlayback: (playback) => set({ playback }),
  setPlayerSelection: (playerSelection) => set({ playerSelection }),
  setScoreDocument: (scoreDocument) => set({ scoreDocument }),
  setScorePreviewDocument: (scorePreviewDocument) => set({ scorePreviewDocument }),
  setError: (error) => set({ error }),
  setScoreOpen: (scoreOpen) => set({ scoreOpen }),
}));
