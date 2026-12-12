import React from "react";
import ReactDOM from "react-dom/client";
import { api } from "../lib/api";
import { ProjectsScreen } from "../screens/ProjectsScreen";
import { useAppStore } from "../store/appStore";
import { registerCaptureLibraryProjects } from "./tauriInvokeMock";
import "../App.css";

const rows = [
  {
    id: "mcp-generated-project",
    title: "MCP Q4 end-to-end proof",
    folderPath: "/tmp/song-maker/mcp-generated-project",
    createdAt: "2026-10-11T10:00:00.000Z",
    updatedAt: "2026-10-11T10:05:00.000Z",
    durationMs: 29_999,
    status: "versions_available",
    cot: "full",
    activeGenerationId: null,
  },
  {
    id: "empty-project",
    title: "Projet vide",
    folderPath: "/tmp/song-maker/empty-project",
    createdAt: "2026-10-11T10:00:00.000Z",
    updatedAt: "2026-10-11T10:00:00.000Z",
    durationMs: null,
    status: "empty",
    cot: "full",
    activeGenerationId: null,
  },
];

registerCaptureLibraryProjects(rows);
if (location.search === "?midi-export") {
  document.body.dataset.exportSteps = "";
  Object.assign(api, {
    loadMix: async () => ({
      id: "mix-v001", sampleRate: 48000, masterGainDb: 0, peakCeilingDb: -1,
      tracks: [{ id: "piano", role: "midi", clips: [], pan: 0, gainDb: 0,
        vst3Effects: [{ enabled: true, pluginPath: "test-effect" }] }],
    }),
    loadScore: async () => ({
      ppq: 960, tempoMap: [], voices: [{ id: "piano", vst3Instrument: { pluginPath: "test-synth" },
        notes: [{ startTick: 0, durationTick: 480, pitch: 60, velocity: 90 }] }],
    }),
    playbackSources: async () => { throw new Error("No audio stems"); },
    loadProductionOverlayDisk: async () => null,
    vst3RenderMidiPcm: async () => {
      document.body.dataset.exportSteps += "instrument ";
      return new Float32Array(9600).fill(0.1).buffer;
    },
    vst3ProcessPcm: async ({ pcmLe }: { pcmLe: number[] }) => {
      document.body.dataset.exportSteps += "insert ";
      return { pcmLe };
    },
    exportAudio: async () => { document.body.dataset.exportSteps += "audio-only"; },
    exportPcmAudio: async (_id: string, { pcmLe }: { pcmLe: Uint8Array }) => {
      document.body.dataset.exportSteps += pcmLe.some(byte => byte !== 0) ? "rendered" : "silent";
    },
  });
}
useAppStore.setState({
  screen: "library",
  project: null,
  projects: [],
  profilesState: null,
  error: null,
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <main className="app-shell">
      <aside className="sidebar" aria-label="Navigation principale">
        <div className="brand">Song Maker</div>
        <nav>
          <button type="button" className="active" aria-current="page">Projets</button>
        </nav>
      </aside>
      <ProjectsScreen />
    </main>
  </React.StrictMode>,
);
