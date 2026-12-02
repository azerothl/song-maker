//! Persistent native VST3 playback graph. The device stream stays open while the Studio
//! transport is mounted; project inserts are hosted by `RealtimePluginRunner` on its audio
//! callback instead of spawning an offline worker for each playback bake.

// The command payloads stay available on every platform so Tauri keeps the same API surface,
// while their fields are consumed only by the Windows audio implementation for now.
#![cfg_attr(not(windows), allow(dead_code))]

use serde::{Deserialize, Serialize};
use std::sync::{mpsc, Mutex};

#[cfg(windows)]
const REALTIME_BLOCK_SIZE: usize = 512;

/// Allocation-free built-in voice used before a MIDI track's audio inserts.
#[cfg(any(windows, test))]
fn builtin_sample(program: &str, pitch: u8, seconds: f64, phase: f64) -> f32 {
    let (sine, cosine) = phase.sin_cos();
    let second = 2.0 * sine * cosine;
    let third = 2.0 * cosine * second - sine;
    // Drop the highest partials at the top of the keyboard.
    let second = if pitch < 125 { second } else { 0.0 };
    let third = if pitch < 115 { third } else { 0.0 };
    match program {
        "drums" => {
            if matches!(pitch, 35 | 36) {
                let phase = std::f64::consts::TAU
                    * (42.0 * seconds + 103.0 * 0.045 * (1.0 - (-seconds / 0.045).exp()));
                (phase.sin() * (-seconds / 0.09).exp()) as f32
            } else {
                let seed = ((seconds * 192_000.0) as u64)
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(u64::from(pitch) * 144_269_504_088_896_341);
                let noise = ((seed >> 32) as u32) as f64 / f64::from(u32::MAX) * 2.0 - 1.0;
                (noise
                    * (-seconds
                        / if matches!(pitch, 42 | 44 | 46) {
                            0.025
                        } else {
                            0.065
                        })
                    .exp()) as f32
            }
        }
        "piano" => {
            let decay = (-seconds / 0.27).exp();
            (sine * (0.09 + 0.62 * decay) + (0.33 * second + 0.17 * third) * decay * decay) as f32
        }
        "epiano" => {
            let decay = (-seconds / 0.34).exp();
            (sine * (0.18 + 0.60 * decay) + (0.06 * second + 0.18 * third) * decay) as f32
        }
        "organ" => (0.55 * sine + 0.22 * second + 0.23 * third) as f32,
        "bass" => (0.76 * sine + 0.19 * second + 0.05 * third) as f32,
        "strings" => {
            let movement = (seconds * 4.1).sin() * 0.15;
            (0.54 * (phase + movement).sin() + 0.28 * second + 0.18 * third) as f32
        }
        "lead" => (0.60 * sine + 0.16 * second + 0.24 * third) as f32,
        "pad" => {
            let movement = (seconds * 2.7).sin() * 0.3;
            (0.75 * (phase + movement).sin() + 0.14 * second + 0.11 * third) as f32
        }
        "pluck" => {
            let decay = (-seconds / 0.11).exp();
            (sine * (0.02 + 0.62 * decay) + (0.23 * second + 0.15 * third) * decay * decay) as f32
        }
        _ => sine as f32,
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeClip {
    pub start_ms: i64,
    pub offset_ms: i64,
    pub duration_ms: i64,
    pub fade_in_ms: i64,
    pub fade_out_ms: i64,
    pub gain_db: f32,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeMidiNote {
    pub start_seconds: f64,
    pub end_seconds: f64,
    pub pitch: u8,
    pub velocity: u8,
    #[serde(default)]
    pub channel: u8,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeMidiController {
    pub seconds: f64,
    pub kind: crate::vst3_host::MidiControllerKind,
    pub channel: u8,
    pub value: u16,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeInstrument {
    pub plugin_path: String,
    pub plugin_name: String,
    #[serde(default)]
    pub parameters: std::collections::BTreeMap<u32, f64>,
    pub state_b64: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeEffect {
    pub id: String,
    pub plugin_path: String,
    pub plugin_name: String,
    pub enabled: bool,
    #[serde(default)]
    pub parameters: std::collections::BTreeMap<u32, f64>,
    pub state_b64: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeTrack {
    #[serde(default)]
    pub program: Option<String>,
    pub id: String,
    pub name: String,
    pub role: String,
    pub path: Option<String>,
    pub gain_db: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
    #[serde(default)]
    pub clips: Vec<RealtimeClip>,
    #[serde(default)]
    pub effects: Vec<RealtimeEffect>,
    pub instrument: Option<RealtimeInstrument>,
    #[serde(default)]
    pub notes: Vec<RealtimeMidiNote>,
    #[serde(default)]
    pub controllers: Vec<RealtimeMidiController>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimePlaybackConfig {
    pub master_gain_db: f32,
    /// Full arrangement duration, including tracks rendered by Web Audio.
    #[serde(default)]
    pub duration_seconds: f64,
    #[serde(default)]
    pub any_solo: bool,
    #[serde(default)]
    pub tracks: Vec<RealtimeTrack>,
}

#[cfg(test)]
mod midi_program_tests {
    use super::*;

    #[test]
    fn legacy_graphs_default_duration_and_new_graphs_keep_the_full_arrangement() {
        let legacy: RealtimePlaybackConfig =
            serde_json::from_value(serde_json::json!({"masterGainDb":0,"tracks":[]})).unwrap();
        assert_eq!(legacy.duration_seconds, 0.0);
        let full: RealtimePlaybackConfig = serde_json::from_value(
            serde_json::json!({"masterGainDb":0,"durationSeconds":8,"tracks":[]}),
        )
        .unwrap();
        assert_eq!(full.duration_seconds, 8.0);
    }

    #[test]
    fn drums_use_percussive_samples_and_every_builtin_program_is_finite() {
        let drum = builtin_sample("drums", 36, 0.03, 0.8);
        let piano = builtin_sample("piano", 36, 0.03, 0.8);
        assert!((drum - piano).abs() > 0.01);
        assert!(builtin_sample("drums", 42, 0.5, 0.8).abs() < 0.001);
        for program in [
            "piano", "epiano", "organ", "bass", "strings", "lead", "pad", "pluck", "drums",
        ] {
            for pitch in 0..128 {
                assert!(builtin_sample(program, pitch, 0.03, 0.8).is_finite());
            }
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimePlaybackStatus {
    pub active_track_ids: Vec<String>,
    pub active_midi_track_ids: Vec<String>,
    pub sample_rate: u32,
    pub duration_seconds: f64,
    pub render_error: bool,
    pub current_seconds: f64,
    pub playing: bool,
    pub diagnostics: Option<RealtimeDiagnostics>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeDiagnostics {
    callback_frames: u64,
    block_frames: u64,
    measured_blocks: u64,
    average_load_permille: u64,
    peak_load_permille: u64,
    over_budget_blocks: u64,
    graph_errors: u64,
    driver_errors: u64,
    track_peak_micros: Vec<(String, u64)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeMonitorConfig {
    pub device_id: Option<String>,
    #[serde(default)]
    pub effects: Vec<RealtimeEffect>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeMonitorStatus {
    pub active: bool,
    pub input_sample_rate: u32,
    pub output_sample_rate: u32,
    pub render_error: bool,
    pub dropped_input_frames: u64,
}

enum WorkerCommand {
    Configure(
        RealtimePlaybackConfig,
        mpsc::SyncSender<Result<RealtimePlaybackStatus, String>>,
    ),
    Play(f64),
    Pause,
    Seek(f64),
    Stop,
    Status(mpsc::SyncSender<Option<RealtimePlaybackStatus>>),
    Diagnostics(bool, bool),
    Preview(
        String,
        Option<String>,
        Option<u8>,
        u8,
        mpsc::SyncSender<bool>,
    ),
    ConfigureMonitor(
        RealtimeMonitorConfig,
        mpsc::SyncSender<Result<RealtimeMonitorStatus, String>>,
    ),
    StopMonitor,
    MonitorStatus(mpsc::SyncSender<Option<RealtimeMonitorStatus>>),
}

#[derive(Default)]
pub struct NativeVst3RealtimeState {
    sender: Mutex<Option<mpsc::Sender<WorkerCommand>>>,
}

impl NativeVst3RealtimeState {
    fn sender(&self) -> Result<mpsc::Sender<WorkerCommand>, String> {
        let mut slot = self
            .sender
            .lock()
            .map_err(|_| "Moteur VST3 indisponible.".to_string())?;
        if let Some(sender) = slot.as_ref() {
            return Ok(sender.clone());
        }
        let (sender, receiver) = mpsc::channel();
        std::thread::Builder::new()
            .name("song-maker-vst3-realtime".into())
            .spawn(move || worker_loop(receiver))
            .map_err(|error| format!("Impossible de démarrer le moteur audio natif : {error}"))?;
        *slot = Some(sender.clone());
        Ok(sender)
    }
}

fn worker_loop(receiver: mpsc::Receiver<WorkerCommand>) {
    #[cfg(windows)]
    let mut runtime: Option<WindowsRuntime> = None;
    #[cfg(windows)]
    let mut monitor_runtime: Option<WindowsMonitorRuntime> = None;
    #[cfg(windows)]
    let mut diagnostics_enabled = false;

    while let Ok(command) = receiver.recv() {
        match command {
            WorkerCommand::Configure(config, reply) => {
                #[cfg(windows)]
                {
                    if let Some(active) = runtime.as_mut() {
                        if active.update_controls_if_same(&config) {
                            let _ = reply.send(Ok(active.snapshot()));
                            continue;
                        }
                    }
                    match WindowsRuntime::create(config) {
                        Ok(next) => {
                            next.set_diagnostics(diagnostics_enabled, false);
                            let status = next.status.clone();
                            runtime = Some(next);
                            let _ = reply.send(Ok(status));
                        }
                        Err(error) => {
                            let _ = reply.send(Err(error));
                        }
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = config;
                    let _ = reply.send(Err(
                        "Le moteur VST3 temps réel est disponible dans la version Windows.".into(),
                    ));
                }
            }
            WorkerCommand::Play(offset) => {
                #[cfg(windows)]
                if let Some(active) = runtime.as_ref() {
                    active.transport.seek(offset);
                    active
                        .transport
                        .playing
                        .store(true, std::sync::atomic::Ordering::Release);
                }
                let _ = offset;
            }
            WorkerCommand::Pause =>
            {
                #[cfg(windows)]
                if let Some(active) = runtime.as_ref() {
                    active.clear_previews();
                    active
                        .transport
                        .playing
                        .store(false, std::sync::atomic::Ordering::Release);
                }
            }
            WorkerCommand::Seek(offset) => {
                #[cfg(windows)]
                if let Some(active) = runtime.as_ref() {
                    active.transport.seek(offset);
                }
                let _ = offset;
            }
            WorkerCommand::Stop => {
                #[cfg(windows)]
                {
                    runtime = None;
                }
            }
            WorkerCommand::Status(reply) => {
                #[cfg(windows)]
                let status = runtime.as_ref().map(WindowsRuntime::snapshot);
                #[cfg(not(windows))]
                let status: Option<RealtimePlaybackStatus> = None;
                let _ = reply.send(status);
            }
            WorkerCommand::Diagnostics(enabled, reset) => {
                #[cfg(windows)]
                {
                    diagnostics_enabled = enabled;
                    if let Some(active) = &runtime {
                        active.set_diagnostics(enabled, reset);
                    }
                }
                let _ = (enabled, reset);
            }
            WorkerCommand::Preview(track, plugin, pitch, velocity, reply) => {
                #[cfg(windows)]
                let accepted = runtime.as_ref().is_some_and(|active| {
                    active.preview_note(&track, plugin.as_deref(), pitch, velocity)
                });
                #[cfg(not(windows))]
                let accepted = {
                    let _ = (track, plugin, pitch, velocity);
                    false
                };
                let _ = reply.send(accepted);
            }
            WorkerCommand::ConfigureMonitor(config, reply) => {
                #[cfg(windows)]
                {
                    monitor_runtime = None;
                    match WindowsMonitorRuntime::create(config) {
                        Ok(next) => {
                            let status = next.snapshot();
                            monitor_runtime = Some(next);
                            let _ = reply.send(Ok(status));
                        }
                        Err(error) => {
                            let _ = reply.send(Err(error));
                        }
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = config;
                    let _ = reply.send(Err(
                        "Le monitoring VST3 natif est disponible dans la version Windows.".into(),
                    ));
                }
            }
            WorkerCommand::StopMonitor => {
                #[cfg(windows)]
                {
                    monitor_runtime = None;
                }
            }
            WorkerCommand::MonitorStatus(reply) => {
                #[cfg(windows)]
                let status = monitor_runtime
                    .as_ref()
                    .map(WindowsMonitorRuntime::snapshot);
                #[cfg(not(windows))]
                let status: Option<RealtimeMonitorStatus> = None;
                let _ = reply.send(status);
            }
        }
    }
}

#[tauri::command]
pub async fn vst3_realtime_configure(
    state: tauri::State<'_, NativeVst3RealtimeState>,
    config: RealtimePlaybackConfig,
) -> Result<RealtimePlaybackStatus, String> {
    let sender = state.sender()?;
    tokio::task::spawn_blocking(move || {
        let (reply, response) = mpsc::sync_channel(1);
        sender
            .send(WorkerCommand::Configure(config, reply))
            .map_err(|_| "Le moteur audio natif s’est arrêté.".to_string())?;
        response
            .recv()
            .map_err(|_| "Le moteur audio natif n’a pas répondu.".to_string())?
    })
    .await
    .map_err(|error| format!("Configuration VST3 interrompue : {error}"))?
}

#[tauri::command]
pub fn vst3_realtime_play(
    state: tauri::State<'_, NativeVst3RealtimeState>,
    offset_seconds: f64,
) -> Result<(), String> {
    let sender = state.sender()?;
    sender
        .send(WorkerCommand::Play(offset_seconds.max(0.0)))
        .map_err(|_| "Le moteur audio natif s’est arrêté.".into())
}

#[tauri::command]
pub fn vst3_realtime_pause(state: tauri::State<'_, NativeVst3RealtimeState>) -> Result<(), String> {
    let sender = state.sender()?;
    sender
        .send(WorkerCommand::Pause)
        .map_err(|_| "Le moteur audio natif s’est arrêté.".into())
}

#[tauri::command]
pub fn vst3_realtime_seek(
    state: tauri::State<'_, NativeVst3RealtimeState>,
    offset_seconds: f64,
) -> Result<(), String> {
    let sender = state.sender()?;
    sender
        .send(WorkerCommand::Seek(offset_seconds.max(0.0)))
        .map_err(|_| "Le moteur audio natif s’est arrêté.".into())
}

#[tauri::command]
pub fn vst3_realtime_stop(state: tauri::State<'_, NativeVst3RealtimeState>) -> Result<(), String> {
    let sender = state.sender()?;
    sender
        .send(WorkerCommand::Stop)
        .map_err(|_| "Le moteur audio natif s’est arrêté.".into())
}

#[tauri::command]
pub fn vst3_realtime_status(
    state: tauri::State<'_, NativeVst3RealtimeState>,
) -> Result<Option<RealtimePlaybackStatus>, String> {
    let sender = state.sender()?;
    let (reply, response) = mpsc::sync_channel(1);
    sender
        .send(WorkerCommand::Status(reply))
        .map_err(|_| "Le moteur audio natif s’est arrêté.".to_string())?;
    response
        .recv()
        .map_err(|_| "Le moteur audio natif n’a pas répondu.".into())
}

#[tauri::command]
pub fn vst3_realtime_diagnostics(
    state: tauri::State<'_, NativeVst3RealtimeState>,
    enabled: bool,
    reset: bool,
) -> Result<(), String> {
    state
        .sender()?
        .send(WorkerCommand::Diagnostics(enabled, reset))
        .map_err(|_| "Moteur VST3 indisponible.".into())
}

#[tauri::command]
pub async fn vst3_realtime_preview_note(
    state: tauri::State<'_, NativeVst3RealtimeState>,
    track_id: String,
    plugin_path: Option<String>,
    pitch: Option<u8>,
    velocity: Option<u8>,
) -> Result<bool, String> {
    let velocity = velocity.unwrap_or(95);
    if pitch.is_some_and(|pitch| pitch > 127) || velocity == 0 || velocity > 127 {
        return Err("Note de préécoute MIDI invalide.".into());
    }
    let sender = state.sender()?;
    let (reply, result) = mpsc::sync_channel(1);
    sender
        .send(WorkerCommand::Preview(
            track_id,
            plugin_path,
            pitch,
            velocity,
            reply,
        ))
        .map_err(|_| "Moteur VST3 indisponible.".to_string())?;
    tokio::task::spawn_blocking(move || {
        result
            .recv()
            .map_err(|_| "Moteur VST3 indisponible.".to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn vst3_monitor_configure(
    state: tauri::State<'_, NativeVst3RealtimeState>,
    config: RealtimeMonitorConfig,
) -> Result<RealtimeMonitorStatus, String> {
    let sender = state.sender()?;
    tokio::task::spawn_blocking(move || {
        let (reply, response) = mpsc::sync_channel(1);
        sender
            .send(WorkerCommand::ConfigureMonitor(config, reply))
            .map_err(|_| "Le moteur audio natif s’est arrêté.".to_string())?;
        response
            .recv()
            .map_err(|_| "Le moteur de monitoring VST3 n’a pas répondu.".to_string())?
    })
    .await
    .map_err(|error| format!("Configuration du monitoring VST3 interrompue : {error}"))?
}

#[tauri::command]
pub fn vst3_monitor_stop(state: tauri::State<'_, NativeVst3RealtimeState>) -> Result<(), String> {
    let sender = state.sender()?;
    sender
        .send(WorkerCommand::StopMonitor)
        .map_err(|_| "Le moteur audio natif s’est arrêté.".into())
}

#[tauri::command]
pub fn vst3_monitor_status(
    state: tauri::State<'_, NativeVst3RealtimeState>,
) -> Result<Option<RealtimeMonitorStatus>, String> {
    let sender = state.sender()?;
    let (reply, response) = mpsc::sync_channel(1);
    sender
        .send(WorkerCommand::MonitorStatus(reply))
        .map_err(|_| "Le moteur audio natif s’est arrêté.".to_string())?;
    response
        .recv()
        .map_err(|_| "Le moteur de monitoring VST3 n’a pas répondu.".into())
}

#[cfg(windows)]
mod windows_engine {
    use super::*;
    use crate::vst3_host::{MidiControllerKind, Vst3MidiControllerFrame};
    use base64::Engine as _;
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{FromSample, Sample, SampleFormat, StreamConfig};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use vst3_host::{
        audio::AudioBuffers,
        midi::{MidiChannel, MidiEvent},
        realtime::{RealtimePluginRunner, RtControl},
        Vst3Host,
    };

    pub(super) struct WindowsRuntime {
        pub(super) status: RealtimePlaybackStatus,
        pub(super) transport: std::sync::Arc<Transport>,
        config: RealtimePlaybackConfig,
        controls: std::sync::Arc<LiveMixControls>,
        track_metrics: Vec<(String, std::sync::Arc<AtomicU64>)>,
        previews: std::collections::HashMap<String, (String, std::sync::Arc<AtomicU64>)>,
        _stream: cpal::Stream,
    }

    pub(super) struct Transport {
        pub(super) position_frames: AtomicU64,
        pending_seek: AtomicU64,
        pub(super) playing: AtomicBool,
        pub(super) sample_rate: u32,
        pub(super) duration_frames: u64,
        pub(super) render_error: AtomicBool,
        metrics: Metrics,
    }

    #[derive(Default)]
    struct Metrics {
        enabled: AtomicBool,
        reset: AtomicBool,
        callback_frames: AtomicU64,
        block_frames: AtomicU64,
        blocks: AtomicU64,
        load_total: AtomicU64,
        load_peak: AtomicU64,
        over_budget: AtomicU64,
        graph_errors: AtomicU64,
        driver_errors: AtomicU64,
    }

    impl Metrics {
        fn record_block(&self, frames: usize, rate: u32, elapsed: std::time::Duration) {
            let budget_nanos = frames as u64 * 1_000_000_000 / u64::from(rate);
            let load = (elapsed.as_nanos() as u64).saturating_mul(1000) / budget_nanos.max(1);
            self.block_frames.store(frames as u64, Ordering::Relaxed);
            self.load_total.fetch_add(load, Ordering::Relaxed);
            self.load_peak.fetch_max(load, Ordering::Relaxed);
            self.blocks.fetch_add(1, Ordering::Relaxed);
            if elapsed.as_nanos() > u128::from(budget_nanos) {
                self.over_budget.fetch_add(1, Ordering::Relaxed);
            }
        }

        fn clear(&self) {
            for counter in [
                &self.block_frames,
                &self.blocks,
                &self.load_total,
                &self.load_peak,
                &self.over_budget,
                &self.graph_errors,
                &self.driver_errors,
            ] {
                counter.store(0, Ordering::Relaxed);
            }
        }
    }

    #[cfg(test)]
    #[test]
    fn diagnostics_counts_over_budget_blocks_and_resets() {
        let metrics = Metrics::default();
        let rate = 48_000;
        metrics.record_block(480, rate, std::time::Duration::from_millis(4));
        metrics.record_block(480, rate, std::time::Duration::from_millis(14));
        assert_eq!(metrics.load_total.load(Ordering::Relaxed), 1800);
        assert_eq!(metrics.load_peak.load(Ordering::Relaxed), 1400);
        assert_eq!(metrics.over_budget.load(Ordering::Relaxed), 1);
        assert_eq!(metrics.blocks.load(Ordering::Relaxed), 2);
        metrics.clear();
        assert_eq!(metrics.blocks.load(Ordering::Relaxed), 0);
        assert_eq!(metrics.over_budget.load(Ordering::Relaxed), 0);
    }

    impl Transport {
        pub(super) fn seek(&self, seconds: f64) {
            let frame = (seconds.max(0.0) * f64::from(self.sample_rate)).round() as u64;
            self.pending_seek
                .store(frame.min(self.duration_frames), Ordering::Release);
        }

        fn take_seek(&self) -> Option<u64> {
            let frame = self.pending_seek.swap(u64::MAX, Ordering::AcqRel);
            (frame != u64::MAX).then_some(frame)
        }

        fn current_frame(&self) -> u64 {
            let frame = self.pending_seek.load(Ordering::Acquire);
            if frame == u64::MAX {
                self.position_frames.load(Ordering::Acquire)
            } else {
                frame
            }
        }
    }

    #[cfg(test)]
    #[test]
    fn pending_seek_survives_an_in_flight_render_block() {
        let transport = Transport {
            position_frames: AtomicU64::new(1_024),
            pending_seek: AtomicU64::new(u64::MAX),
            playing: AtomicBool::new(true),
            sample_rate: 96_000,
            duration_frames: 96_000,
            render_error: AtomicBool::new(false),
            metrics: Metrics::default(),
        };
        transport.seek(0.0);
        transport.position_frames.store(1_536, Ordering::Release);
        assert_eq!(transport.current_frame(), 0);
        assert_eq!(transport.take_seek(), Some(0));
        assert_eq!(transport.take_seek(), None);

        transport.seek(0.25);
        transport.seek(43_201.0 / 96_000.0);
        assert_eq!(transport.take_seek(), Some(43_201));
    }

    #[derive(Clone)]
    struct ClipFrames {
        start: u64,
        source_offset: u64,
        duration: u64,
        fade_in: u64,
        fade_out: u64,
        gain: f32,
    }

    struct ParameterSlot {
        id: u32,
        value_bits: AtomicU64,
    }

    struct TrackMixControls {
        gain_bits: AtomicU32,
        pan_bits: AtomicU32,
        mute: AtomicBool,
        solo: AtomicBool,
    }

    struct LiveMixControls {
        master_gain_bits: AtomicU32,
        any_solo: AtomicBool,
        tracks: std::collections::HashMap<String, std::sync::Arc<TrackMixControls>>,
        plugins: std::collections::HashMap<String, std::sync::Arc<Vec<ParameterSlot>>>,
    }

    impl LiveMixControls {
        fn update(&self, config: &RealtimePlaybackConfig) {
            self.master_gain_bits.store(
                db_to_gain(config.master_gain_db).to_bits(),
                Ordering::Release,
            );
            self.any_solo.store(config.any_solo, Ordering::Release);
            for track in &config.tracks {
                if let Some(control) = self.tracks.get(&track.id) {
                    control
                        .gain_bits
                        .store(db_to_gain(track.gain_db).to_bits(), Ordering::Release);
                    control
                        .pan_bits
                        .store(track.pan.clamp(-1.0, 1.0).to_bits(), Ordering::Release);
                    control.mute.store(track.mute, Ordering::Release);
                    control.solo.store(track.solo, Ordering::Release);
                }
                if let Some(instrument) = track.instrument.as_ref() {
                    update_plugin_parameters(
                        &self.plugins,
                        &plugin_key(&track.id, "instrument"),
                        &instrument.parameters,
                    );
                }
                for effect in &track.effects {
                    update_plugin_parameters(
                        &self.plugins,
                        &plugin_key(&track.id, &effect.id),
                        &effect.parameters,
                    );
                }
            }
        }
    }

    fn update_plugin_parameters(
        plugins: &std::collections::HashMap<String, std::sync::Arc<Vec<ParameterSlot>>>,
        key: &str,
        parameters: &std::collections::BTreeMap<u32, f64>,
    ) {
        let Some(slots) = plugins.get(key) else {
            return;
        };
        for slot in slots.iter() {
            if let Some(value) = parameters.get(&slot.id) {
                if value.is_finite() && (0.0..=1.0).contains(value) {
                    slot.value_bits.store(value.to_bits(), Ordering::Release);
                }
            }
        }
    }

    fn plugin_key(track_id: &str, insert_id: &str) -> String {
        format!("{track_id}::{insert_id}")
    }

    struct Processor {
        runner: Option<RealtimePluginRunner>,
        control: Option<RtControl>,
        buffers: AudioBuffers,
        parameters: std::sync::Arc<Vec<ParameterSlot>>,
        applied_parameters: Vec<u64>,
        latency_frames: u64,
        preview_token: u64,
        preview_note: Option<u8>,
        preview_remaining: usize,
        preview_tail: usize,
    }

    impl Processor {
        fn new(
            plugin: vst3_host::Plugin,
            input_channels: usize,
            output_channels: usize,
            sample_rate: u32,
            parameters: &std::collections::BTreeMap<u32, f64>,
        ) -> Result<Self, String> {
            let (mut runner, control) = RealtimePluginRunner::new(plugin, 4096);
            runner
                .start()
                .map_err(|error| format!("Impossible de démarrer le plugin VST3 : {error}"))?;
            let latency_frames = if input_channels > 0 {
                u64::from(runner.plugin().latency_samples())
            } else {
                0
            };
            Ok(Self {
                runner: Some(runner),
                control: Some(control),
                buffers: AudioBuffers::new(
                    input_channels,
                    output_channels,
                    REALTIME_BLOCK_SIZE,
                    f64::from(sample_rate),
                ),
                parameters: std::sync::Arc::new(
                    parameters
                        .iter()
                        .map(|(id, value)| ParameterSlot {
                            id: *id,
                            value_bits: AtomicU64::new(value.to_bits()),
                        })
                        .collect(),
                ),
                applied_parameters: parameters.values().map(|value| value.to_bits()).collect(),
                latency_frames,
                preview_token: 0,
                preview_note: None,
                preview_remaining: 0,
                preview_tail: 0,
            })
        }

        fn apply_parameter_updates(&mut self) -> bool {
            let Some(control) = self.control.as_mut() else {
                return false;
            };
            let mut changed = false;
            for (index, slot) in self.parameters.iter().enumerate() {
                let value = slot.value_bits.load(Ordering::Acquire);
                if self.applied_parameters[index] == value {
                    continue;
                }
                if control.set_parameter(slot.id, f64::from_bits(value)) {
                    self.applied_parameters[index] = value;
                    changed = true;
                }
            }
            changed
        }

        fn apply(&mut self, audio: &mut [[f32; 2]], frames: usize) -> bool {
            let parameters_changed = self.apply_parameter_updates();
            let buffers = &mut self.buffers;
            if !buffers.inputs.is_empty() {
                for (frame, sample) in audio.iter().take(frames).enumerate() {
                    buffers.inputs[0][frame] = sample[0];
                    if buffers.inputs.len() > 1 {
                        buffers.inputs[1][frame] = sample[1];
                    } else {
                        buffers.inputs[0][frame] = (sample[0] + sample[1]) * 0.5;
                    }
                }
            }
            for channel in &mut buffers.outputs {
                channel[..frames].fill(0.0);
            }
            buffers.block_size = frames;
            let Some(runner) = self.runner.as_mut() else {
                return false;
            };
            if let Err(error) = runner.process(buffers) {
                eprintln!("VST3 realtime effect processing failed: {error}");
                return false;
            }
            if parameters_changed {
                self.latency_frames = u64::from(runner.plugin().latency_samples());
            }
            for (frame, sample) in audio.iter_mut().take(frames).enumerate() {
                sample[0] = buffers.outputs[0][frame];
                sample[1] = buffers
                    .outputs
                    .get(1)
                    .map_or(sample[0], |channel| channel[frame]);
            }
            true
        }

        fn send_event(&mut self, offset: usize, event: MidiEvent) -> bool {
            let Some(control) = self.control.as_mut() else {
                return false;
            };
            control.send_midi_at(event, offset as i32)
        }

        fn send_note(
            &mut self,
            offset: usize,
            on: bool,
            channel: u8,
            pitch: u8,
            velocity: u8,
        ) -> bool {
            let Some(channel) = MidiChannel::from_index(channel) else {
                return false;
            };
            let event = if on {
                MidiEvent::NoteOn {
                    channel,
                    note: pitch,
                    velocity,
                }
            } else {
                MidiEvent::NoteOff {
                    channel,
                    note: pitch,
                    velocity: 0,
                }
            };
            self.send_event(offset, event)
        }

        fn send_controller(&mut self, offset: usize, event: &Vst3MidiControllerFrame) -> bool {
            let Some(channel) = MidiChannel::from_index(event.channel) else {
                return false;
            };
            self.send_event(offset, event.kind.event(channel, event.value))
        }

        fn release_preview(&mut self, offset: usize) -> bool {
            self.preview_remaining = 0;
            self.preview_note
                .take()
                .is_none_or(|pitch| self.send_note(offset, false, 0, pitch, 0))
        }

        fn schedule_preview(
            &mut self,
            command: u64,
            sample_rate: u32,
            frames: usize,
            occupied: &[bool; 128],
            scheduled: &[MidiEventFrame],
            end: u64,
        ) -> bool {
            if command != self.preview_token {
                self.preview_token = command;
                if !self.release_preview(0) {
                    return false;
                }
                let pitch = (command & 127) as u8;
                let velocity = ((command >> 8) & 127) as u8;
                if velocity == 0 {
                    self.preview_tail = 0;
                } else if !occupied[usize::from(pitch)]
                    && !scheduled
                        .iter()
                        .take_while(|event| event.frame < end)
                        .any(|event| event.channel == 0 && event.pitch == pitch)
                {
                    if !self.send_note(0, true, 0, pitch, velocity) {
                        return false;
                    }
                    self.preview_note = Some(pitch);
                    self.preview_remaining = sample_rate as usize * 180 / 1000;
                    self.preview_tail = self.preview_remaining + sample_rate as usize * 120 / 1000;
                }
            }
            if self.preview_note.is_some_and(|pitch| {
                scheduled
                    .iter()
                    .take_while(|event| event.frame < end)
                    .any(|event| event.channel == 0 && event.pitch == pitch)
            }) && !self.release_preview(0)
            {
                return false;
            }
            if self.preview_note.is_some()
                && self.preview_remaining < frames
                && !self.release_preview(self.preview_remaining)
            {
                return false;
            }
            self.preview_remaining = self.preview_remaining.saturating_sub(frames);
            true
        }

        fn render_instrument(&mut self, frames: usize) -> bool {
            self.apply_parameter_updates();
            let Some(runner) = self.runner.as_mut() else {
                return false;
            };
            for channel in &mut self.buffers.outputs {
                channel[..frames].fill(0.0);
            }
            self.buffers.block_size = frames;
            if let Err(error) = runner.process(&mut self.buffers) {
                eprintln!("VST3 realtime instrument processing failed: {error}");
                return false;
            }
            true
        }
    }

    impl Drop for Processor {
        fn drop(&mut self) {
            if let Some(mut runner) = self.runner.take() {
                let _ = runner.stop();
                drop(runner);
            }
            if let Some(mut control) = self.control.take() {
                while control.service_teardown() {}
            }
        }
    }

    struct MidiEventFrame {
        frame: u64,
        end_frame: u64,
        on: bool,
        pitch: u8,
        velocity: u8,
        channel: u8,
    }

    struct TrackRuntime {
        program: String,
        is_midi: bool,
        pcm: Vec<[f32; 2]>,
        clips: Vec<ClipFrames>,
        controls: std::sync::Arc<TrackMixControls>,
        instrument: Option<Processor>,
        effects: Vec<Processor>,
        notes: Vec<RealtimeMidiNote>,
        midi_events: Vec<MidiEventFrame>,
        controllers: Vec<Vst3MidiControllerFrame>,
        controller_lanes: Vec<Vec<usize>>,
        controller_cursor: usize,
        vst_notes: [[bool; 128]; 16],
        active_velocity: [u8; 128],
        active_start_frames: [u64; 128],
        active_end_frames: [u64; 128],
        midi_phase_steps: [f64; 128],
        midi_phases: [f64; 128],
        event_cursor: usize,
        last_seek_generation: u64,
        latency_frames: u64,
        aligned_generation: u64,
        aligned_input: u64,
        aligned_read: usize,
        aligned_block: [[f32; 2]; REALTIME_BLOCK_SIZE],
        peak_micros: std::sync::Arc<AtomicU64>,
        preview: std::sync::Arc<AtomicU64>,
    }

    impl TrackRuntime {
        fn render_idle_preview(
            &mut self,
            frames: usize,
            sample_rate: u32,
            out: &mut [[f32; 2]],
        ) -> bool {
            out[..frames].fill([0.0, 0.0]);
            let Some(instrument) = self.instrument.as_mut() else {
                return true;
            };
            let command = self.preview.load(Ordering::Relaxed);
            let changed = command != instrument.preview_token;
            if !changed && instrument.preview_tail == 0 && instrument.preview_note.is_none() {
                return true;
            }
            if !instrument.schedule_preview(command, sample_rate, frames, &[false; 128], &[], 0)
                || !instrument.render_instrument(frames)
            {
                return false;
            }
            let gain = 0.5;
            if instrument.preview_tail > 0 {
                for (i, sample) in out.iter_mut().take(frames).enumerate() {
                    sample[0] = instrument.buffers.outputs[0][i] * gain;
                    sample[1] = instrument
                        .buffers
                        .outputs
                        .get(1)
                        .map_or(sample[0], |channel| channel[i] * gain);
                }
                instrument.preview_tail = instrument.preview_tail.saturating_sub(frames);
            }
            true
        }

        fn release_midi(&mut self) -> bool {
            let Some(instrument) = self.instrument.as_mut() else {
                return true;
            };
            let mut ok = true;
            for lane in &self.controller_lanes {
                if let Some(first) = lane.first() {
                    let event = &self.controllers[*first];
                    let reset = if event.kind == MidiControllerKind::PitchBend {
                        8192
                    } else {
                        0
                    };
                    ok &= instrument.send_controller(
                        0,
                        &Vst3MidiControllerFrame {
                            value: reset,
                            ..*event
                        },
                    );
                }
            }
            for (channel, notes) in self.vst_notes.iter_mut().enumerate() {
                for (pitch, active) in notes.iter_mut().enumerate() {
                    if *active {
                        ok &= instrument.send_note(0, false, channel as u8, pitch as u8, 0);
                        *active = false;
                    }
                }
            }
            ok
        }

        fn render_aligned(
            &mut self,
            start: u64,
            frames: usize,
            sample_rate: u32,
            seek_generation: u64,
            out: &mut [[f32; 2]],
        ) -> bool {
            let latency_frames = self
                .effects
                .iter()
                .map(|effect| effect.latency_frames)
                .sum::<u64>();
            if latency_frames > u64::from(sample_rate) * 2 {
                return false;
            }
            let mut preroll = 0;
            if self.aligned_generation != seek_generation || self.latency_frames != latency_frames {
                if self.latency_frames != latency_frames {
                    self.latency_frames = latency_frames;
                    self.last_seek_generation = u64::MAX;
                }
                self.aligned_generation = seek_generation;
                self.aligned_input = start;
                self.aligned_read = REALTIME_BLOCK_SIZE;
                preroll = latency_frames;
            }
            if latency_frames == 0 {
                return self.render(start, frames, sample_rate, seek_generation, out);
            }
            let mut written = 0;
            while written < frames {
                if self.aligned_read == REALTIME_BLOCK_SIZE {
                    // Keep the insert's usual block size even when its delay is only a few frames.
                    let mut block = [[0.0; 2]; REALTIME_BLOCK_SIZE];
                    if !self.render(
                        self.aligned_input,
                        REALTIME_BLOCK_SIZE,
                        sample_rate,
                        seek_generation,
                        &mut block,
                    ) {
                        self.aligned_generation = u64::MAX;
                        return false;
                    }
                    self.aligned_block = block;
                    self.aligned_input += REALTIME_BLOCK_SIZE as u64;
                    self.aligned_read = preroll.min(REALTIME_BLOCK_SIZE as u64) as usize;
                    preroll -= self.aligned_read as u64;
                }
                let count = (frames - written).min(REALTIME_BLOCK_SIZE - self.aligned_read);
                out[written..written + count].copy_from_slice(
                    &self.aligned_block[self.aligned_read..self.aligned_read + count],
                );
                self.aligned_read += count;
                written += count;
            }
            true
        }

        fn render(
            &mut self,
            start: u64,
            frames: usize,
            sample_rate: u32,
            seek_generation: u64,
            out: &mut [[f32; 2]],
        ) -> bool {
            out[..frames].fill([0.0, 0.0]);
            if self.is_midi {
                if self.last_seek_generation != seek_generation && !self.release_midi() {
                    return false;
                }
                if let Some(instrument) = self.instrument.as_mut() {
                    if self.last_seek_generation != seek_generation {
                        for lane in &self.controller_lanes {
                            let before = lane
                                .partition_point(|index| self.controllers[*index].frame < start);
                            if before > 0
                                && !instrument
                                    .send_controller(0, &self.controllers[lane[before - 1]])
                            {
                                return false;
                            }
                        }
                        self.controller_cursor = self
                            .controllers
                            .partition_point(|event| event.frame < start);
                        self.event_cursor = self
                            .midi_events
                            .partition_point(|event| event.frame < start);
                        for note in &self.notes {
                            let on = (note.start_seconds.max(0.0) * f64::from(sample_rate)) as u64;
                            let off = (note.end_seconds.max(0.0) * f64::from(sample_rate)) as u64;
                            if on < start && off > start {
                                if !instrument.send_note(
                                    0,
                                    true,
                                    note.channel,
                                    note.pitch,
                                    note.velocity,
                                ) {
                                    return false;
                                }
                                self.vst_notes[usize::from(note.channel)]
                                    [usize::from(note.pitch)] = true;
                            }
                        }
                        self.last_seek_generation = seek_generation;
                    }
                    let end = start.saturating_add(frames as u64);
                    if !instrument.schedule_preview(
                        self.preview.load(Ordering::Relaxed),
                        sample_rate,
                        frames,
                        &self.vst_notes[0],
                        &self.midi_events[self.event_cursor..],
                        end,
                    ) {
                        return false;
                    }
                    instrument.preview_tail = instrument.preview_tail.saturating_sub(frames);
                    loop {
                        let note = self.midi_events.get(self.event_cursor);
                        let controller = self.controllers.get(self.controller_cursor);
                        if let Some(event) = controller.filter(|event| {
                            event.frame < end && note.is_none_or(|note| event.frame <= note.frame)
                        }) {
                            if !instrument
                                .send_controller(event.frame.saturating_sub(start) as usize, event)
                            {
                                return false;
                            }
                            self.controller_cursor += 1;
                            continue;
                        }
                        let Some(event) = note else { break };
                        if event.frame >= end {
                            break;
                        }
                        if event.frame >= start {
                            if !instrument.send_note(
                                (event.frame - start) as usize,
                                event.on,
                                event.channel,
                                event.pitch,
                                event.velocity,
                            ) {
                                return false;
                            }
                            self.vst_notes[usize::from(event.channel)][usize::from(event.pitch)] =
                                event.on;
                        }
                        self.event_cursor += 1;
                    }
                    if !instrument.render_instrument(frames) {
                        return false;
                    }
                    for (frame, sample) in out.iter_mut().take(frames).enumerate() {
                        sample[0] = instrument.buffers.outputs[0][frame];
                        sample[1] = instrument
                            .buffers
                            .outputs
                            .get(1)
                            .map_or(sample[0], |channel| channel[frame]);
                    }
                } else {
                    self.render_basic_midi(start, frames, sample_rate, seek_generation, out);
                }
            } else {
                for clip in &self.clips {
                    let clip_end = clip.start.saturating_add(clip.duration);
                    for (frame, output) in out.iter_mut().take(frames).enumerate() {
                        let timeline = start.saturating_add(frame as u64);
                        if timeline < clip.start || timeline >= clip_end {
                            continue;
                        }
                        let within = timeline - clip.start;
                        let source = clip.source_offset.saturating_add(within) as usize;
                        let Some(sample) = self.pcm.get(source) else {
                            continue;
                        };
                        let mut gain = clip.gain;
                        if clip.fade_in > 0 && within < clip.fade_in {
                            gain *= within as f32 / clip.fade_in as f32;
                        }
                        if clip.fade_out > 0 && clip.duration.saturating_sub(within) < clip.fade_out
                        {
                            gain *=
                                clip.duration.saturating_sub(within) as f32 / clip.fade_out as f32;
                        }
                        output[0] += sample[0] * gain;
                        output[1] += sample[1] * gain;
                    }
                }
            }

            for effect in &mut self.effects {
                if !effect.apply(out, frames) {
                    return false;
                }
            }
            true
        }

        fn mix_gains(&self, any_solo: bool) -> (f32, f32) {
            let solo_gate = self.controls.solo.load(Ordering::Acquire);
            let muted = self.controls.mute.load(Ordering::Acquire) || (any_solo && !solo_gate);
            let gain = if muted {
                0.0
            } else {
                f32::from_bits(self.controls.gain_bits.load(Ordering::Acquire))
            };
            let pan = f32::from_bits(self.controls.pan_bits.load(Ordering::Acquire));
            let (pan_l, pan_r) = equal_power_pan(pan);
            (gain * pan_l, gain * pan_r)
        }

        fn render_basic_midi(
            &mut self,
            start: u64,
            frames: usize,
            sample_rate: u32,
            seek_generation: u64,
            out: &mut [[f32; 2]],
        ) {
            if self.last_seek_generation != seek_generation {
                self.active_velocity.fill(0);
                self.midi_phases.fill(0.0);
                self.event_cursor = self
                    .midi_events
                    .partition_point(|event| event.frame < start);
                for note in &self.notes {
                    let on = (note.start_seconds.max(0.0) * f64::from(sample_rate)) as u64;
                    let off = (note.end_seconds.max(0.0) * f64::from(sample_rate)) as u64;
                    if on < start && off > start {
                        let pitch = usize::from(note.pitch);
                        self.active_velocity[pitch] = note.velocity;
                        self.active_start_frames[pitch] = on;
                        self.active_end_frames[pitch] = off;
                    }
                }
                self.last_seek_generation = seek_generation;
            }

            let attack = match self.program.as_str() {
                "drums" | "pluck" => 0.003,
                "piano" | "epiano" => 0.006,
                "strings" => 0.075,
                "pad" => 0.11,
                _ => 0.012,
            };
            for (index, sample) in out[..frames].iter_mut().enumerate() {
                let frame = start + index as u64;
                while let Some(event) = self.midi_events.get(self.event_cursor) {
                    if event.frame > frame {
                        break;
                    }
                    let pitch = usize::from(event.pitch);
                    if event.on {
                        self.active_velocity[pitch] = event.velocity;
                        self.active_start_frames[pitch] = event.frame;
                        self.active_end_frames[pitch] = event.end_frame;
                        self.midi_phases[pitch] = 0.0;
                    } else {
                        self.active_velocity[pitch] = 0;
                    }
                    self.event_cursor += 1;
                }

                let mut value = 0.0f32;
                for pitch in 0..128 {
                    let velocity = self.active_velocity[pitch];
                    let end = self.active_end_frames[pitch];
                    if velocity == 0 || frame >= end {
                        self.active_velocity[pitch] = 0;
                        continue;
                    }
                    let local = frame.saturating_sub(self.active_start_frames[pitch]) as f64
                        / f64::from(sample_rate);
                    let remaining = end.saturating_sub(frame) as f64 / f64::from(sample_rate);
                    let envelope = (local / attack).min(1.0).min((remaining / 0.045).max(0.0));
                    let tone =
                        builtin_sample(&self.program, pitch as u8, local, self.midi_phases[pitch]);
                    value += tone * envelope as f32 * (f32::from(velocity) / 127.0) * 0.18;
                    self.midi_phases[pitch] += self.midi_phase_steps[pitch];
                    if self.midi_phases[pitch] >= std::f64::consts::TAU {
                        self.midi_phases[pitch] -= std::f64::consts::TAU;
                    }
                }
                *sample = [value, value];
            }
        }
    }

    fn equal_power_pan(pan: f32) -> (f32, f32) {
        let angle = (pan.clamp(-1.0, 1.0) + 1.0) * std::f32::consts::FRAC_PI_4;
        (angle.cos(), angle.sin())
    }

    struct AudioGraph {
        tracks: Vec<TrackRuntime>,
        controls: std::sync::Arc<LiveMixControls>,
        transport: std::sync::Arc<Transport>,
        scratch: [[f32; 2]; REALTIME_BLOCK_SIZE],
        track_scratch: [[f32; 2]; REALTIME_BLOCK_SIZE],
        was_playing: bool,
        seek_generation: u64,
    }

    impl AudioGraph {
        fn render(&mut self, output: &mut [f32], channels: usize) {
            output.fill(0.0);
            let frames = output.len() / channels.max(1);
            let metrics = &self.transport.metrics;
            if metrics.reset.swap(false, Ordering::AcqRel) {
                metrics.clear();
                for track in &self.tracks {
                    track.peak_micros.store(0, Ordering::Relaxed);
                }
            }
            let measured = metrics.enabled.load(Ordering::Relaxed);
            if measured {
                metrics
                    .callback_frames
                    .store(frames as u64, Ordering::Relaxed);
            }
            if channels == 0 || !self.transport.playing.load(Ordering::Acquire) {
                if self.was_playing {
                    for track in &mut self.tracks {
                        let released = track.release_midi();
                        let flushed = track.instrument.as_mut().is_none_or(|instrument| {
                            instrument.preview_tail = 0;
                            instrument.release_preview(0) && instrument.render_instrument(1)
                        });
                        if !released || !flushed {
                            metrics.graph_errors.fetch_add(1, Ordering::Relaxed);
                            self.transport.render_error.store(true, Ordering::Release);
                        }
                    }
                    self.was_playing = false;
                }
                if channels > 0 {
                    for output in output.chunks_mut(REALTIME_BLOCK_SIZE * channels) {
                        let count = output.len() / channels;
                        for track in &mut self.tracks {
                            if !track.render_idle_preview(
                                count,
                                self.transport.sample_rate,
                                &mut self.track_scratch,
                            ) {
                                metrics.graph_errors.fetch_add(1, Ordering::Relaxed);
                                self.transport.render_error.store(true, Ordering::Release);
                                continue;
                            }
                            for (i, sample) in self.track_scratch[..count].iter().enumerate() {
                                let frame = &mut output[i * channels..(i + 1) * channels];
                                frame[0] += if channels == 1 {
                                    (sample[0] + sample[1]) * 0.5
                                } else {
                                    sample[0]
                                };
                                if channels > 1 {
                                    frame[1] += sample[1];
                                }
                            }
                        }
                    }
                }
                return;
            }
            self.was_playing = true;
            let mut processed = 0usize;
            while processed < frames {
                let count = (frames - processed).min(REALTIME_BLOCK_SIZE);
                if let Some(frame) = self.transport.take_seek() {
                    self.transport
                        .position_frames
                        .store(frame, Ordering::Release);
                    self.seek_generation = self.seek_generation.wrapping_add(1);
                }
                let start = self.transport.position_frames.load(Ordering::Acquire);
                if start >= self.transport.duration_frames {
                    self.transport.playing.store(false, Ordering::Release);
                    break;
                }
                let count = count.min((self.transport.duration_frames - start) as usize);
                if count == 0 {
                    self.transport.playing.store(false, Ordering::Release);
                    break;
                }
                self.scratch[..count].fill([0.0, 0.0]);
                let mut any_failed = false;
                let block_start = measured.then(std::time::Instant::now);
                for track in &mut self.tracks {
                    let track_start = measured.then(std::time::Instant::now);
                    let ok = track.render_aligned(
                        start,
                        count,
                        self.transport.sample_rate,
                        self.seek_generation,
                        &mut self.track_scratch,
                    );
                    if let Some(track_start) = track_start {
                        track
                            .peak_micros
                            .fetch_max(track_start.elapsed().as_micros() as u64, Ordering::Relaxed);
                    }
                    if !ok {
                        any_failed = true;
                        continue;
                    }
                    let (left, right) =
                        track.mix_gains(self.controls.any_solo.load(Ordering::Acquire));
                    for frame in 0..count {
                        self.scratch[frame][0] += self.track_scratch[frame][0] * left;
                        self.scratch[frame][1] += self.track_scratch[frame][1] * right;
                    }
                }
                if any_failed {
                    metrics.graph_errors.fetch_add(1, Ordering::Relaxed);
                    self.transport.render_error.store(true, Ordering::Release);
                }
                let master_gain =
                    f32::from_bits(self.controls.master_gain_bits.load(Ordering::Acquire));
                for frame in 0..count {
                    let dest = (processed + frame) * channels;
                    if channels == 1 {
                        output[dest] =
                            (self.scratch[frame][0] + self.scratch[frame][1]) * 0.5 * master_gain;
                    } else {
                        output[dest] = self.scratch[frame][0] * master_gain;
                        output[dest + 1] = self.scratch[frame][1] * master_gain;
                    }
                }
                self.transport
                    .position_frames
                    .store(start + count as u64, Ordering::Release);
                processed += count;
                if let Some(block_start) = block_start {
                    metrics.record_block(count, self.transport.sample_rate, block_start.elapsed());
                }
            }
        }
    }

    fn load_processor(
        path: &str,
        params: &std::collections::BTreeMap<u32, f64>,
        state_b64: Option<&str>,
        input_channels: usize,
        rate: u32,
    ) -> Result<Processor, String> {
        let path = validated_plugin_path(path)?;
        if crate::vst3_host::InsertCompatibility::for_path(&path)
            != crate::vst3_host::InsertCompatibility::Standard
        {
            return Err("Cet effet VST3 doit être rendu dans un processus isolé.".into());
        }
        let mut host = Vst3Host::builder()
            .sample_rate(f64::from(rate))
            .block_size(REALTIME_BLOCK_SIZE)
            .input_channels(input_channels)
            .output_channels(2)
            .build()
            .map_err(|error| format!("Configuration de l’hôte VST3 impossible : {error}"))?;
        let mut plugin = host
            .load_plugin(path)
            .map_err(|error| format!("Chargement VST3 impossible : {error}"))?;
        if let Some(encoded) = state_b64.filter(|value| !value.is_empty()) {
            let state = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|error| format!("État VST3 invalide : {error}"))?;
            if state.len() > 24 * 1024 * 1024 {
                return Err("L’état du plugin VST3 dépasse 24 Mio.".into());
            }
            plugin
                .load_state(&state)
                .map_err(|error| format!("Restauration du plugin VST3 impossible : {error}"))?;
        }
        for (id, value) in params {
            if !value.is_finite() || !(0.0..=1.0).contains(value) {
                return Err("Valeur de paramètre VST3 invalide.".into());
            }
            plugin
                .set_parameter(*id, *value)
                .map_err(|error| format!("Réglage VST3 impossible : {error}"))?;
        }
        let (input_bus, output_bus) =
            crate::vst3_host::configure_audio_buses(&mut plugin, input_channels > 0)?;
        Processor::new(plugin, input_bus.1, output_bus.1, rate, params)
    }

    fn validated_plugin_path(path: &str) -> Result<PathBuf, String> {
        let candidate = Path::new(path.trim());
        if candidate
            .extension()
            .and_then(|ext| ext.to_str())
            .is_none_or(|ext| !ext.eq_ignore_ascii_case("vst3"))
        {
            return Err("Le plugin doit être un module .vst3.".into());
        }
        let resolved = candidate
            .canonicalize()
            .map_err(|error| format!("Plugin VST3 inaccessible : {error}"))?;
        let allowed = crate::vst3_spike::default_scan_roots()
            .into_iter()
            .any(|root| {
                root.canonicalize()
                    .ok()
                    .is_some_and(|root| resolved.starts_with(root))
            });
        if !allowed {
            return Err("Le plugin VST3 doit se trouver dans un dossier scanné.".into());
        }
        Ok(resolved)
    }

    fn read_stereo(path: &str, target_rate: u32) -> Result<Vec<[f32; 2]>, String> {
        let mut reader = hound::WavReader::open(path)
            .map_err(|error| format!("Lecture de la piste audio impossible : {error}"))?;
        let spec = reader.spec();
        let mut samples: Vec<f32> = match spec.sample_format {
            hound::SampleFormat::Float => reader
                .samples::<f32>()
                .collect::<Result<_, _>>()
                .map_err(|error| error.to_string())?,
            hound::SampleFormat::Int => {
                let scale = (1i64 << spec.bits_per_sample.saturating_sub(1)) as f32;
                reader
                    .samples::<i32>()
                    .map(|sample| sample.map(|value| value as f32 / scale))
                    .collect::<Result<_, _>>()
                    .map_err(|error| error.to_string())?
            }
        };
        let peak = samples
            .iter()
            .fold(0.0f32, |max, sample| max.max(sample.abs()));
        if peak > 2.0 {
            let scale = if peak > 16_000.0 { 32_768.0 } else { peak };
            for sample in &mut samples {
                *sample /= scale;
            }
        }
        let channels = usize::from(spec.channels.max(1));
        let mut stereo: Vec<[f32; 2]> = samples
            .chunks(channels)
            .map(|frame| {
                let left = *frame.first().unwrap_or(&0.0);
                [left, *frame.get(1).unwrap_or(&left)]
            })
            .collect();
        if spec.sample_rate != target_rate && !stereo.is_empty() {
            let ratio = f64::from(target_rate) / f64::from(spec.sample_rate);
            let output_len = (stereo.len() as f64 * ratio).ceil() as usize;
            let source = stereo;
            stereo = Vec::with_capacity(output_len);
            for index in 0..output_len {
                let position = index as f64 / ratio;
                let base = position.floor() as usize;
                let frac = (position - base as f64) as f32;
                let a = source.get(base).copied().unwrap_or([0.0; 2]);
                let b = source.get(base + 1).copied().unwrap_or(a);
                stereo.push([a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac]);
            }
        }
        Ok(stereo)
    }

    struct MonitorShared {
        render_error: AtomicBool,
        dropped_input_frames: AtomicU64,
    }

    pub(super) struct WindowsMonitorRuntime {
        input_sample_rate: u32,
        output_sample_rate: u32,
        shared: std::sync::Arc<MonitorShared>,
        _input_stream: cpal::Stream,
        _output_stream: cpal::Stream,
    }

    impl WindowsMonitorRuntime {
        pub(super) fn snapshot(&self) -> RealtimeMonitorStatus {
            RealtimeMonitorStatus {
                active: true,
                input_sample_rate: self.input_sample_rate,
                output_sample_rate: self.output_sample_rate,
                render_error: self.shared.render_error.load(Ordering::Acquire),
                dropped_input_frames: self.shared.dropped_input_frames.load(Ordering::Acquire),
            }
        }

        pub(super) fn create(config: RealtimeMonitorConfig) -> Result<Self, String> {
            let effects: Vec<_> = config
                .effects
                .into_iter()
                .filter(|effect| effect.enabled)
                .collect();
            if effects.is_empty() {
                return Err("La piste choisie ne possède aucun insert VST3 actif.".into());
            }

            let (input_device, _) =
                crate::native_capture::pick_device(config.device_id.as_deref())?;
            let input_supported = input_device.default_input_config().map_err(|error| {
                format!("Configuration de l’entrée de monitoring inaccessible : {error}")
            })?;
            let input_rate = input_supported.sample_rate().0;
            let input_channels = usize::from(input_supported.channels());
            if input_channels == 0 {
                return Err("L’entrée de monitoring ne fournit aucun canal audio.".into());
            }

            let output_device = cpal::default_host()
                .default_output_device()
                .ok_or_else(|| {
                    "Aucune sortie audio native n’est disponible pour le monitoring VST3."
                        .to_string()
                })?;
            let output_supported = output_device.default_output_config().map_err(|error| {
                format!("Configuration de la sortie de monitoring inaccessible : {error}")
            })?;
            let output_rate = output_supported.sample_rate().0;
            let output_channels = usize::from(output_supported.channels());
            if output_channels == 0 || output_channels > 8 {
                return Err(format!(
                    "La sortie de monitoring expose un nombre de canaux non pris en charge : {output_channels}."
                ));
            }

            let mut processors = Vec::with_capacity(effects.len());
            for effect in effects {
                processors.push(
                    load_processor(
                        &effect.plugin_path,
                        &effect.parameters,
                        effect.state_b64.as_deref(),
                        2,
                        output_rate,
                    )
                    .map_err(|error| {
                        format!(
                            "Monitoring · {} ({}) : {error}",
                            effect.plugin_name, effect.id
                        )
                    })?,
                );
            }

            let capacity = usize::try_from(input_rate)
                .unwrap_or(48_000)
                .clamp(8_192, 192_000);
            let (producer, consumer) = rtrb::RingBuffer::<[f32; 2]>::new(capacity);
            let shared = std::sync::Arc::new(MonitorShared {
                render_error: AtomicBool::new(false),
                dropped_input_frames: AtomicU64::new(0),
            });
            let input_config: StreamConfig = input_supported.clone().into();
            let input_stream = match input_supported.sample_format() {
                SampleFormat::F32 => build_monitor_input::<f32>(
                    &input_device,
                    &input_config,
                    input_channels,
                    producer,
                    shared.clone(),
                )?,
                SampleFormat::F64 => build_monitor_input::<f64>(
                    &input_device,
                    &input_config,
                    input_channels,
                    producer,
                    shared.clone(),
                )?,
                SampleFormat::I8 => build_monitor_input::<i8>(
                    &input_device,
                    &input_config,
                    input_channels,
                    producer,
                    shared.clone(),
                )?,
                SampleFormat::I16 => build_monitor_input::<i16>(
                    &input_device,
                    &input_config,
                    input_channels,
                    producer,
                    shared.clone(),
                )?,
                SampleFormat::I32 => build_monitor_input::<i32>(
                    &input_device,
                    &input_config,
                    input_channels,
                    producer,
                    shared.clone(),
                )?,
                SampleFormat::I64 => build_monitor_input::<i64>(
                    &input_device,
                    &input_config,
                    input_channels,
                    producer,
                    shared.clone(),
                )?,
                SampleFormat::U8 => build_monitor_input::<u8>(
                    &input_device,
                    &input_config,
                    input_channels,
                    producer,
                    shared.clone(),
                )?,
                SampleFormat::U16 => build_monitor_input::<u16>(
                    &input_device,
                    &input_config,
                    input_channels,
                    producer,
                    shared.clone(),
                )?,
                SampleFormat::U32 => build_monitor_input::<u32>(
                    &input_device,
                    &input_config,
                    input_channels,
                    producer,
                    shared.clone(),
                )?,
                other => {
                    return Err(format!(
                        "Format d’entrée de monitoring non pris en charge : {other}."
                    ))
                }
            };

            let monitor = MonitorGraph {
                effects: processors,
                consumer,
                input_rate,
                output_rate,
                phase: 0.0,
                current: [0.0; 2],
                next: [0.0; 2],
                primed: false,
                scratch: [[0.0; 2]; REALTIME_BLOCK_SIZE],
            };
            let output_config: StreamConfig = output_supported.clone().into();
            let output_stream = match output_supported.sample_format() {
                SampleFormat::F32 => build_monitor_output::<f32>(
                    &output_device,
                    &output_config,
                    output_channels,
                    monitor,
                    shared.clone(),
                )?,
                SampleFormat::F64 => build_monitor_output::<f64>(
                    &output_device,
                    &output_config,
                    output_channels,
                    monitor,
                    shared.clone(),
                )?,
                SampleFormat::I8 => build_monitor_output::<i8>(
                    &output_device,
                    &output_config,
                    output_channels,
                    monitor,
                    shared.clone(),
                )?,
                SampleFormat::I16 => build_monitor_output::<i16>(
                    &output_device,
                    &output_config,
                    output_channels,
                    monitor,
                    shared.clone(),
                )?,
                SampleFormat::I32 => build_monitor_output::<i32>(
                    &output_device,
                    &output_config,
                    output_channels,
                    monitor,
                    shared.clone(),
                )?,
                SampleFormat::I64 => build_monitor_output::<i64>(
                    &output_device,
                    &output_config,
                    output_channels,
                    monitor,
                    shared.clone(),
                )?,
                SampleFormat::U8 => build_monitor_output::<u8>(
                    &output_device,
                    &output_config,
                    output_channels,
                    monitor,
                    shared.clone(),
                )?,
                SampleFormat::U16 => build_monitor_output::<u16>(
                    &output_device,
                    &output_config,
                    output_channels,
                    monitor,
                    shared.clone(),
                )?,
                SampleFormat::U32 => build_monitor_output::<u32>(
                    &output_device,
                    &output_config,
                    output_channels,
                    monitor,
                    shared.clone(),
                )?,
                other => {
                    return Err(format!(
                        "Format de sortie de monitoring non pris en charge : {other}."
                    ))
                }
            };

            output_stream.play().map_err(|error| {
                format!("Impossible de démarrer la sortie de monitoring VST3 : {error}")
            })?;
            input_stream.play().map_err(|error| {
                format!("Impossible de démarrer l’entrée de monitoring VST3 : {error}")
            })?;
            Ok(Self {
                input_sample_rate: input_rate,
                output_sample_rate: output_rate,
                shared,
                _input_stream: input_stream,
                _output_stream: output_stream,
            })
        }
    }

    fn build_monitor_input<T>(
        device: &cpal::Device,
        config: &StreamConfig,
        channels: usize,
        mut producer: rtrb::Producer<[f32; 2]>,
        shared: std::sync::Arc<MonitorShared>,
    ) -> Result<cpal::Stream, String>
    where
        T: Sample + cpal::SizedSample + Send + 'static,
        f32: FromSample<T>,
    {
        let input_error = shared.clone();
        device
            .build_input_stream(
                config,
                move |data: &[T], _| {
                    for frame in data.chunks(channels) {
                        let left = frame.first().copied().map(f32::from_sample).unwrap_or(0.0);
                        let right = frame.get(1).copied().map(f32::from_sample).unwrap_or(left);
                        if producer.push([left, right]).is_err() {
                            shared.dropped_input_frames.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                },
                move |_error| {
                    input_error.render_error.store(true, Ordering::Release);
                },
                None,
            )
            .map_err(|error| format!("Impossible d’ouvrir l’entrée de monitoring : {error}"))
    }

    struct MonitorGraph {
        effects: Vec<Processor>,
        consumer: rtrb::Consumer<[f32; 2]>,
        input_rate: u32,
        output_rate: u32,
        phase: f64,
        current: [f32; 2],
        next: [f32; 2],
        primed: bool,
        scratch: [[f32; 2]; REALTIME_BLOCK_SIZE],
    }

    impl MonitorGraph {
        fn source_frame(&mut self) -> [f32; 2] {
            if !self.primed {
                let prebuffer = REALTIME_BLOCK_SIZE.saturating_mul(2);
                if self.consumer.slots() < prebuffer {
                    return [0.0; 2];
                }
                self.current = self.consumer.pop().unwrap_or([0.0; 2]);
                self.next = self.consumer.pop().unwrap_or(self.current);
                self.phase = 0.0;
                self.primed = true;
            }
            let blend = self.phase as f32;
            let frame = [
                self.current[0] + (self.next[0] - self.current[0]) * blend,
                self.current[1] + (self.next[1] - self.current[1]) * blend,
            ];
            self.phase += f64::from(self.input_rate) / f64::from(self.output_rate.max(1));
            while self.phase >= 1.0 {
                self.current = self.next;
                match self.consumer.pop() {
                    Ok(next) => self.next = next,
                    Err(_) => {
                        self.next = [0.0; 2];
                        self.primed = false;
                    }
                }
                self.phase -= 1.0;
            }
            frame
        }

        fn render(&mut self, output: &mut [f32], channels: usize) -> bool {
            output.fill(0.0);
            if channels == 0 {
                return true;
            }
            let frames = output.len() / channels;
            let mut processed = 0usize;
            while processed < frames {
                let count = (frames - processed).min(REALTIME_BLOCK_SIZE);
                for frame in 0..count {
                    self.scratch[frame] = self.source_frame();
                }
                for effect in &mut self.effects {
                    if !effect.apply(&mut self.scratch, count) {
                        return false;
                    }
                }
                for frame in 0..count {
                    let dest = (processed + frame) * channels;
                    if channels == 1 {
                        output[dest] = (self.scratch[frame][0] + self.scratch[frame][1]) * 0.5;
                    } else {
                        output[dest] = self.scratch[frame][0];
                        output[dest + 1] = self.scratch[frame][1];
                    }
                }
                processed += count;
            }
            true
        }
    }

    fn build_monitor_output<T>(
        device: &cpal::Device,
        config: &StreamConfig,
        channels: usize,
        mut monitor: MonitorGraph,
        shared: std::sync::Arc<MonitorShared>,
    ) -> Result<cpal::Stream, String>
    where
        T: Sample + cpal::SizedSample + FromSample<f32> + Send + 'static,
    {
        let output_error = shared.clone();
        let mut float_output = vec![0.0f32; channels.saturating_mul(8192)];
        device
            .build_output_stream(
                config,
                move |data: &mut [T], _| {
                    if data.len() > float_output.len() {
                        data.fill(T::from_sample(0.0));
                        shared.render_error.store(true, Ordering::Release);
                        return;
                    }
                    let scratch = &mut float_output[..data.len()];
                    if !monitor.render(scratch, channels) {
                        scratch.fill(0.0);
                        shared.render_error.store(true, Ordering::Release);
                    }
                    for (target, value) in data.iter_mut().zip(scratch.iter().copied()) {
                        *target = T::from_sample(value);
                    }
                },
                move |_error| {
                    output_error.render_error.store(true, Ordering::Release);
                },
                None,
            )
            .map_err(|error| format!("Impossible d’ouvrir la sortie de monitoring : {error}"))
    }

    impl WindowsRuntime {
        pub(super) fn clear_previews(&self) {
            for (_, request) in self.previews.values() {
                let current = request.load(Ordering::Relaxed);
                if current & 0xffff != 0 {
                    request.store((current & !0xffff).wrapping_add(1 << 16), Ordering::Release);
                }
            }
        }

        pub(super) fn preview_note(
            &self,
            track: &str,
            plugin: Option<&str>,
            pitch: Option<u8>,
            velocity: u8,
        ) -> bool {
            let Some((path, request)) = self.previews.get(track) else {
                return false;
            };
            if plugin != Some(path.as_str()) {
                return false;
            }
            if pitch.is_some() {
                self.clear_previews();
            }
            let sequence = (request.load(Ordering::Relaxed) & !0xffff).wrapping_add(1 << 16);
            let command = pitch.map_or(0, |pitch| u64::from(pitch) | (u64::from(velocity) << 8));
            request.store(sequence | command, Ordering::Release);
            true
        }

        pub(super) fn set_diagnostics(&self, enabled: bool, reset: bool) {
            self.transport
                .metrics
                .enabled
                .store(enabled, Ordering::Relaxed);
            if reset {
                self.transport.metrics.reset.store(true, Ordering::Release);
            }
        }

        pub(super) fn update_controls_if_same(&mut self, config: &RealtimePlaybackConfig) -> bool {
            if !same_graph_structure(&self.config, config) {
                return false;
            }
            self.controls.update(config);
            self.config = config.clone();
            true
        }

        pub(super) fn snapshot(&self) -> RealtimePlaybackStatus {
            let mut status = self.status.clone();
            status.render_error = self.transport.render_error.load(Ordering::Acquire);
            status.current_seconds =
                self.transport.current_frame() as f64 / f64::from(self.transport.sample_rate);
            status.playing = self.transport.playing.load(Ordering::Acquire);
            let metrics = &self.transport.metrics;
            status.diagnostics = metrics.enabled.load(Ordering::Relaxed).then(|| {
                let blocks = metrics.blocks.load(Ordering::Relaxed);
                RealtimeDiagnostics {
                    callback_frames: metrics.callback_frames.load(Ordering::Relaxed),
                    block_frames: metrics.block_frames.load(Ordering::Relaxed),
                    measured_blocks: blocks,
                    average_load_permille: metrics.load_total.load(Ordering::Relaxed)
                        / blocks.max(1),
                    peak_load_permille: metrics.load_peak.load(Ordering::Relaxed),
                    over_budget_blocks: metrics.over_budget.load(Ordering::Relaxed),
                    graph_errors: metrics.graph_errors.load(Ordering::Relaxed),
                    driver_errors: metrics.driver_errors.load(Ordering::Relaxed),
                    track_peak_micros: self
                        .track_metrics
                        .iter()
                        .map(|(track, time)| (track.clone(), time.load(Ordering::Relaxed)))
                        .collect(),
                }
            });
            status
        }

        pub(super) fn create(config: RealtimePlaybackConfig) -> Result<Self, String> {
            let host = cpal::default_host();
            let device = host.default_output_device().ok_or_else(|| {
                "Aucune sortie audio native n’est disponible pour le moteur VST3.".to_string()
            })?;
            let supported = device.default_output_config().map_err(|error| {
                format!("Lecture de la configuration de sortie impossible : {error}")
            })?;
            let sample_rate = supported.sample_rate().0;
            let channels = usize::from(supported.channels());
            if channels == 0 || channels > 8 {
                return Err(format!(
                    "La sortie audio expose un nombre de canaux non pris en charge : {channels}."
                ));
            }
            let stream_config: StreamConfig = supported.clone().into();
            if !config.tracks.iter().any(|track| {
                track.effects.iter().any(|effect| effect.enabled) || track.instrument.is_some()
            }) {
                return Err("Aucune piste MIDI ou audio ne possède d’insert VST3 actif.".into());
            }
            let any_solo = config.any_solo;
            if !config.duration_seconds.is_finite()
                || !(0.0..=86_400.0).contains(&config.duration_seconds)
            {
                return Err("Durée du projet invalide pour la lecture native.".into());
            }
            let mut duration_frames =
                (config.duration_seconds * f64::from(sample_rate)).ceil() as u64;
            let mut active_track_ids = Vec::new();
            let mut active_midi_track_ids = Vec::new();
            let mut tracks = Vec::with_capacity(config.tracks.len());
            let mut track_controls = std::collections::HashMap::new();
            let mut track_metrics = Vec::with_capacity(config.tracks.len());
            let mut previews = std::collections::HashMap::new();
            let mut plugin_parameters = std::collections::HashMap::new();
            for track in &config.tracks {
                let track_control = std::sync::Arc::new(TrackMixControls {
                    gain_bits: AtomicU32::new(db_to_gain(track.gain_db).to_bits()),
                    pan_bits: AtomicU32::new(track.pan.clamp(-1.0, 1.0).to_bits()),
                    mute: AtomicBool::new(track.mute),
                    solo: AtomicBool::new(track.solo),
                });
                track_controls.insert(track.id.clone(), track_control.clone());
                let is_midi = track.role.eq_ignore_ascii_case("midi")
                    || track.instrument.is_some()
                    || !track.notes.is_empty();
                let mut pcm = Vec::new();
                let mut clips = Vec::new();
                if !is_midi {
                    let path = track.path.as_deref().ok_or_else(|| {
                        format!("Fichier audio manquant pour la piste {}.", track.name)
                    })?;
                    pcm = read_stereo(path, sample_rate)?;
                    let clip_source = if track.clips.is_empty() {
                        vec![RealtimeClip {
                            start_ms: 0,
                            offset_ms: 0,
                            duration_ms: (pcm.len() as f64 * 1000.0 / f64::from(sample_rate))
                                .round() as i64,
                            fade_in_ms: 0,
                            fade_out_ms: 0,
                            gain_db: 0.0,
                        }]
                    } else {
                        track.clips.clone()
                    };
                    for clip in clip_source {
                        let start = ms_to_frames(clip.start_ms, sample_rate);
                        let offset = ms_to_frames(clip.offset_ms, sample_rate);
                        let duration = ms_to_frames(clip.duration_ms, sample_rate);
                        clips.push(ClipFrames {
                            start,
                            source_offset: offset,
                            duration,
                            fade_in: ms_to_frames(clip.fade_in_ms, sample_rate),
                            fade_out: ms_to_frames(clip.fade_out_ms, sample_rate),
                            gain: db_to_gain(clip.gain_db),
                        });
                        duration_frames = duration_frames.max(start.saturating_add(duration));
                    }
                    active_track_ids.push(track.id.clone());
                } else {
                    for note in &track.notes {
                        if !note.start_seconds.is_finite()
                            || !note.end_seconds.is_finite()
                            || note.start_seconds < 0.0
                            || note.end_seconds <= note.start_seconds
                            || note.pitch > 127
                            || note.velocity > 127
                            || note.channel > 15
                        {
                            return Err(format!(
                                "Partition MIDI invalide sur la piste {}.",
                                track.name
                            ));
                        }
                        duration_frames =
                            duration_frames.max((note.end_seconds * f64::from(sample_rate)) as u64);
                    }
                    active_midi_track_ids.push(track.id.clone());
                }
                let instrument = track
                    .instrument
                    .as_ref()
                    .map(|plugin| {
                        let processor = load_processor(
                            &plugin.plugin_path,
                            &plugin.parameters,
                            plugin.state_b64.as_deref(),
                            0,
                            sample_rate,
                        )?;
                        plugin_parameters.insert(
                            plugin_key(&track.id, "instrument"),
                            processor.parameters.clone(),
                        );
                        Ok::<Processor, String>(processor)
                    })
                    .transpose()
                    .map_err(|error| {
                        let name = track
                            .instrument
                            .as_ref()
                            .map(|plugin| plugin.plugin_name.as_str())
                            .unwrap_or("instrument");
                        format!("Piste MIDI {} · {name} : {error}", track.name)
                    })?;
                let mut effects = Vec::new();
                for effect in track.effects.iter().filter(|effect| effect.enabled) {
                    let processor = load_processor(
                        &effect.plugin_path,
                        &effect.parameters,
                        effect.state_b64.as_deref(),
                        2,
                        sample_rate,
                    )
                    .map_err(|error| {
                        format!(
                            "Piste {} · {} ({}) : {error}",
                            track.name, effect.plugin_name, effect.id
                        )
                    })?;
                    plugin_parameters.insert(
                        plugin_key(&track.id, &effect.id),
                        processor.parameters.clone(),
                    );
                    effects.push(processor);
                }
                let mut midi_events = Vec::with_capacity(track.notes.len().saturating_mul(2));
                for note in &track.notes {
                    let start_frame = (note.start_seconds * f64::from(sample_rate)) as u64;
                    let end_frame =
                        ((note.end_seconds * f64::from(sample_rate)) as u64).max(start_frame + 1);
                    midi_events.push(MidiEventFrame {
                        frame: start_frame,
                        end_frame,
                        on: true,
                        pitch: note.pitch,
                        velocity: note.velocity,
                        channel: note.channel,
                    });
                    midi_events.push(MidiEventFrame {
                        frame: end_frame,
                        end_frame,
                        on: false,
                        pitch: note.pitch,
                        velocity: 0,
                        channel: note.channel,
                    });
                }
                midi_events.sort_by_key(|event| (event.frame, event.on));
                if track.controllers.len() > 100_000
                    || track.controllers.iter().any(|event| {
                        !event.seconds.is_finite()
                            || !(0.0..=86_400.0).contains(&event.seconds)
                            || !event.kind.valid(event.channel, event.value)
                    })
                {
                    return Err(format!(
                        "Contrôleurs MIDI invalides sur la piste {}.",
                        track.name
                    ));
                }
                let mut controllers: Vec<_> = track
                    .controllers
                    .iter()
                    .map(|event| Vst3MidiControllerFrame {
                        frame: (event.seconds * f64::from(sample_rate)).round() as u64,
                        channel: event.channel,
                        kind: event.kind,
                        value: event.value,
                    })
                    .collect();
                controllers.sort_by_key(|event| event.frame);
                let mut controller_lanes = vec![Vec::new(); 48];
                for (index, event) in controllers.iter().enumerate() {
                    let kind = match event.kind {
                        MidiControllerKind::Modulation => 0,
                        MidiControllerKind::Sustain => 1,
                        MidiControllerKind::PitchBend => 2,
                    };
                    controller_lanes[usize::from(event.channel) * 3 + kind].push(index);
                }
                if let Some(last) = controllers.last() {
                    duration_frames = duration_frames.max(last.frame + 1);
                }
                let latency_frames = effects
                    .iter()
                    .map(|effect| effect.latency_frames)
                    .sum::<u64>();
                if latency_frames > u64::from(sample_rate) * 2 {
                    return Err(format!(
                        "La compensation de la piste {} dépasse deux secondes.",
                        track.name
                    ));
                }
                let peak_micros = std::sync::Arc::new(AtomicU64::new(0));
                track_metrics.push((track.id.clone(), peak_micros.clone()));
                let preview = std::sync::Arc::new(AtomicU64::new(0));
                if let Some(plugin) = &track.instrument {
                    previews.insert(
                        track.id.clone(),
                        (plugin.plugin_path.clone(), preview.clone()),
                    );
                }
                tracks.push(TrackRuntime {
                    program: track.program.clone().unwrap_or_else(|| "piano".into()),
                    is_midi,
                    pcm,
                    clips,
                    controls: track_control,
                    instrument,
                    effects,
                    notes: track.notes.clone(),
                    midi_events,
                    controllers,
                    controller_lanes,
                    controller_cursor: 0,
                    vst_notes: [[false; 128]; 16],
                    active_velocity: [0; 128],
                    active_start_frames: [0; 128],
                    active_end_frames: [0; 128],
                    midi_phase_steps: std::array::from_fn(|pitch| {
                        let frequency = 440.0 * 2.0_f64.powf((pitch as f64 - 69.0) / 12.0);
                        std::f64::consts::TAU * frequency / f64::from(sample_rate)
                    }),
                    midi_phases: [0.0; 128],
                    event_cursor: 0,
                    last_seek_generation: u64::MAX,
                    latency_frames,
                    aligned_generation: u64::MAX,
                    aligned_input: 0,
                    aligned_read: REALTIME_BLOCK_SIZE,
                    aligned_block: [[0.0; 2]; REALTIME_BLOCK_SIZE],
                    peak_micros,
                    preview,
                });
            }
            duration_frames = duration_frames.max(1);
            let transport = std::sync::Arc::new(Transport {
                position_frames: AtomicU64::new(0),
                pending_seek: AtomicU64::new(u64::MAX),
                playing: AtomicBool::new(false),
                sample_rate,
                duration_frames,
                render_error: AtomicBool::new(false),
                metrics: Metrics::default(),
            });
            let controls = std::sync::Arc::new(LiveMixControls {
                master_gain_bits: AtomicU32::new(db_to_gain(config.master_gain_db).to_bits()),
                any_solo: AtomicBool::new(any_solo),
                tracks: track_controls,
                plugins: plugin_parameters,
            });
            let graph = AudioGraph {
                tracks,
                controls: controls.clone(),
                transport: transport.clone(),
                scratch: [[0.0; 2]; REALTIME_BLOCK_SIZE],
                track_scratch: [[0.0; 2]; REALTIME_BLOCK_SIZE],
                was_playing: false,
                seek_generation: 0,
            };
            let format = supported.sample_format();
            let stream = match format {
                SampleFormat::F32 => {
                    build_output_stream::<f32>(&device, &stream_config, format, channels, graph)?
                }
                SampleFormat::F64 => {
                    build_output_stream::<f64>(&device, &stream_config, format, channels, graph)?
                }
                SampleFormat::I8 => {
                    build_output_stream::<i8>(&device, &stream_config, format, channels, graph)?
                }
                SampleFormat::I16 => {
                    build_output_stream::<i16>(&device, &stream_config, format, channels, graph)?
                }
                SampleFormat::I32 => {
                    build_output_stream::<i32>(&device, &stream_config, format, channels, graph)?
                }
                SampleFormat::I64 => {
                    build_output_stream::<i64>(&device, &stream_config, format, channels, graph)?
                }
                SampleFormat::U8 => {
                    build_output_stream::<u8>(&device, &stream_config, format, channels, graph)?
                }
                SampleFormat::U16 => {
                    build_output_stream::<u16>(&device, &stream_config, format, channels, graph)?
                }
                SampleFormat::U32 => {
                    build_output_stream::<u32>(&device, &stream_config, format, channels, graph)?
                }
                other => {
                    return Err(format!(
                        "Format de sortie natif non pris en charge : {other}."
                    ))
                }
            };
            stream.play().map_err(|error| {
                format!("Impossible de démarrer la sortie audio VST3 : {error}")
            })?;
            Ok(Self {
                status: RealtimePlaybackStatus {
                    active_track_ids,
                    active_midi_track_ids,
                    sample_rate,
                    duration_seconds: duration_frames as f64 / f64::from(sample_rate),
                    render_error: false,
                    current_seconds: 0.0,
                    playing: false,
                    diagnostics: None,
                },
                transport,
                config,
                controls,
                track_metrics,
                previews,
                _stream: stream,
            })
        }
    }

    fn same_graph_structure(
        current: &RealtimePlaybackConfig,
        next: &RealtimePlaybackConfig,
    ) -> bool {
        if current.tracks.len() != next.tracks.len()
            || current.duration_seconds != next.duration_seconds
        {
            return false;
        }
        current.tracks.iter().zip(&next.tracks).all(|(a, b)| {
            let same_instrument = match (&a.instrument, &b.instrument) {
                (None, None) => true,
                (Some(a), Some(b)) => {
                    a.plugin_path == b.plugin_path
                        && a.plugin_name == b.plugin_name
                        && a.state_b64 == b.state_b64
                }
                _ => false,
            };
            let same_effects = a.effects.len() == b.effects.len()
                && a.effects.iter().zip(&b.effects).all(|(a, b)| {
                    a.id == b.id
                        && a.plugin_path == b.plugin_path
                        && a.plugin_name == b.plugin_name
                        && a.enabled == b.enabled
                        && a.state_b64 == b.state_b64
                });
            a.id == b.id
                && a.program == b.program
                && a.role == b.role
                && a.path == b.path
                && a.clips == b.clips
                && a.notes == b.notes
                && a.controllers == b.controllers
                && same_instrument
                && same_effects
        })
    }

    fn ms_to_frames(ms: i64, sample_rate: u32) -> u64 {
        ((ms.max(0) as u128 * u128::from(sample_rate)) / 1000).min(u64::MAX as u128) as u64
    }
    fn db_to_gain(db: f32) -> f32 {
        if db.is_finite() {
            10.0f32.powf(db.clamp(-96.0, 24.0) / 20.0)
        } else {
            1.0
        }
    }

    fn build_output_stream<T>(
        device: &cpal::Device,
        config: &StreamConfig,
        _format: SampleFormat,
        channels: usize,
        mut graph: AudioGraph,
    ) -> Result<cpal::Stream, String>
    where
        T: Sample + cpal::SizedSample + FromSample<f32> + Send + 'static,
    {
        let errors = graph.transport.clone();
        let mut float_output = vec![0.0f32; channels.saturating_mul(8192)];
        device
            .build_output_stream(
                config,
                move |data: &mut [T], _| {
                    if data.len() > float_output.len() {
                        data.fill(T::from_sample(0.0));
                        graph
                            .transport
                            .metrics
                            .graph_errors
                            .fetch_add(1, Ordering::Relaxed);
                        graph.transport.render_error.store(true, Ordering::Release);
                        return;
                    }
                    let scratch = &mut float_output[..data.len()];
                    graph.render(scratch, channels);
                    for (target, value) in data.iter_mut().zip(scratch.iter().copied()) {
                        *target = T::from_sample(value);
                    }
                },
                move |_error| {
                    errors.metrics.driver_errors.fetch_add(1, Ordering::Relaxed);
                    errors.render_error.store(true, Ordering::Release);
                },
                None,
            )
            .map_err(|error| format!("Impossible d’ouvrir la sortie audio native : {error}"))
    }
}

#[cfg(windows)]
use windows_engine::{WindowsMonitorRuntime, WindowsRuntime};
