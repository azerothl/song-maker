//! Hôte VST3 hors ligne pour le bus master (#326).
//!
//! Le VST est chargé dans un processus enfant, lancé par la même application. Un plugin qui
//! plante ou se bloque ne peut donc pas faire tomber la fenêtre Tauri. La première tranche est
//! Windows/VST3, rendu hors ligne et éditeur natif isolé. Le traitement temps réel et AU ne sont
//! pas pris en charge.

use crate::vst3_spike::Vst3CatalogEntry;
#[cfg(windows)]
use crate::vst3_spike::{default_scan_roots, scan_roots};
#[cfg(windows)]
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
#[cfg(any(windows, test))]
use std::path::Path;
#[cfg(windows)]
use std::path::PathBuf;
#[cfg(windows)]
use std::process::{Child, Command, ExitStatus, Stdio};
#[cfg(windows)]
use std::time::{Duration, Instant};

#[cfg(windows)]
const SAMPLE_BLOCK: usize = 512;
#[cfg(windows)]
const MAX_PCM_BYTES: usize = 512 * 1024 * 1024;
#[cfg(windows)]
const WORKER_TIMEOUT: Duration = Duration::from_secs(300);
#[cfg(windows)]
const INSPECT_TIMEOUT: Duration = Duration::from_secs(8);
#[cfg(windows)]
const EDITOR_START_TIMEOUT: Duration = Duration::from_secs(45);
#[cfg(windows)]
const EDITOR_MAX_DURATION: Duration = Duration::from_secs(60 * 60 * 8);
#[cfg(windows)]
const MAX_PLUGIN_STATE_BYTES: usize = 24 * 1024 * 1024;
const MAX_PLUGIN_PARAMETER_COUNT: usize = 16_384;
#[cfg(windows)]
type AudioBusSelection = (usize, usize);

pub(crate) fn validate_plugin_parameters(parameters: &BTreeMap<u32, f64>) -> Result<(), String> {
    if parameters.len() > MAX_PLUGIN_PARAMETER_COUNT {
        return Err(format!(
            "Ce plugin expose plus de {MAX_PLUGIN_PARAMETER_COUNT} réglages VST3 pris en charge."
        ));
    }
    if parameters
        .values()
        .any(|value| !value.is_finite() || !(0.0..=1.0).contains(value))
    {
        return Err("Une valeur de réglage VST3 est invalide.".into());
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vst3ParameterInfo {
    pub id: u32,
    pub name: String,
    pub value: f64,
    pub default_value: f64,
    pub unit: String,
    pub step_count: i32,
    pub can_automate: bool,
    pub read_only: bool,
    pub bypass: bool,
    pub formatted_value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vst3PluginDescription {
    pub path: String,
    pub name: String,
    pub vendor: String,
    pub version: String,
    pub category: String,
    pub audio_inputs: u32,
    pub audio_outputs: u32,
    pub has_midi_input: bool,
    pub parameters: Vec<Vst3ParameterInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vst3ProcessedPcm {
    /// Little-endian interleaved float32 stereo samples.
    pub pcm_le: Vec<u8>,
    /// Additional gain reduction used to keep the plugin output under the mix ceiling.
    pub peak_trim_db: f32,
    pub latency_samples: u32,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg(windows)]
struct WorkerRequest {
    operation: String,
    plugin_path: String,
    #[serde(default)]
    parameters: BTreeMap<u32, f64>,
    #[serde(default)]
    sample_rate: u32,
    #[serde(default)]
    peak_ceiling_db: f32,
    #[serde(default)]
    plugin_state_b64: Option<String>,
    input_path: Option<String>,
    output_path: Option<String>,
    #[serde(default)]
    render_frames: usize,
    #[serde(default)]
    midi_notes: Vec<Vst3MidiNote>,
    #[serde(default)]
    midi_controllers: Vec<Vst3MidiControllerFrame>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerResponse {
    ok: bool,
    error: Option<String>,
    plugin: Option<Vst3PluginDescription>,
    peak_trim_db: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    latency_samples: Option<u32>,
    #[serde(default)]
    plugin_state_b64: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vst3MidiNote {
    pub start_frame: u64,
    pub end_frame: u64,
    pub pitch: u8,
    pub velocity: u8,
    #[serde(default)]
    pub channel: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MidiControllerKind {
    Modulation,
    Sustain,
    PitchBend,
}

impl MidiControllerKind {
    #[cfg(windows)]
    fn maximum(self) -> u16 {
        match self {
            Self::PitchBend => 16383,
            _ => 127,
        }
    }

    #[cfg(windows)]
    pub(crate) fn valid(self, channel: u8, value: u16) -> bool {
        channel < 16 && value <= self.maximum()
    }

    #[cfg(windows)]
    pub(crate) fn event(
        self,
        channel: vst3_host::midi::MidiChannel,
        value: u16,
    ) -> vst3_host::midi::MidiEvent {
        use vst3_host::midi::MidiEvent;
        match self {
            Self::PitchBend => MidiEvent::PitchBend { channel, value },
            Self::Modulation | Self::Sustain => MidiEvent::ControlChange {
                channel,
                controller: if self == Self::Modulation { 1 } else { 64 },
                value: value as u8,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Vst3MidiControllerFrame {
    pub frame: u64,
    pub kind: MidiControllerKind,
    pub channel: u8,
    pub value: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vst3EditorResult {
    pub parameters: BTreeMap<u32, f64>,
    pub plugin_state_b64: Option<String>,
}

#[cfg(windows)]
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditorWorkerRequest {
    plugin_path: String,
    #[serde(default)]
    parameters: BTreeMap<u32, f64>,
    #[serde(default)]
    plugin_state_b64: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditorWorkerResponse {
    ok: bool,
    error: Option<String>,
    #[serde(default)]
    parameters: BTreeMap<u32, f64>,
    #[serde(default)]
    plugin_state_b64: Option<String>,
}

#[cfg(windows)]
struct WorkerExecution {
    response: WorkerResponse,
    output_pcm: Option<Vec<u8>>,
}

fn error_response(error: impl Into<String>) -> WorkerResponse {
    WorkerResponse {
        ok: false,
        error: Some(error.into()),
        plugin: None,
        peak_trim_db: None,
        latency_samples: None,
        plugin_state_b64: None,
    }
}

#[cfg(windows)]
fn plugin_path_in_scan_roots(path: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(path.trim());
    if !path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("vst3"))
    {
        return Err("Choisissez un dossier de plugin .vst3 affiché par le scan.".into());
    }
    let canonical = path
        .canonicalize()
        .map_err(|e| format!("Plugin VST3 inaccessible : {e}"))?;
    if !canonical.is_dir() && !canonical.is_file() {
        return Err("Le module VST3 sélectionné n’est ni un fichier ni un dossier.".into());
    }
    let allowed = default_scan_roots().into_iter().any(|root| {
        root.canonicalize()
            .ok()
            .is_some_and(|root| canonical.starts_with(root))
    });
    if !allowed {
        return Err("Le plugin doit se trouver dans un dossier VST3 scanné.".into());
    }
    Ok(canonical)
}

#[tauri::command]
pub fn vst3_list_plugins() -> Result<Vec<Vst3CatalogEntry>, String> {
    #[cfg(not(windows))]
    {
        Err("L’hôte VST3 est actuellement disponible dans la version Windows.".into())
    }

    #[cfg(windows)]
    {
        let mut plugins = scan_roots(&default_scan_roots());
        plugins.retain(|plugin| plugin.binary_path.is_some());
        plugins.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        plugins.dedup_by(|a, b| a.path.eq_ignore_ascii_case(&b.path));
        Ok(plugins)
    }
}

/// Return only inspectable VST3 audio effects. Instruments and generators are deliberately
/// excluded so they cannot be mistaken for inserts in the track mixer.
#[tauri::command]
pub async fn vst3_list_effect_plugins(
    on_effect: tauri::ipc::Channel<Vst3CatalogEntry>,
) -> Result<Vec<Vst3CatalogEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || list_effect_plugins(on_effect))
        .await
        .map_err(|error| error.to_string())?
}

fn list_effect_plugins(
    on_effect: tauri::ipc::Channel<Vst3CatalogEntry>,
) -> Result<Vec<Vst3CatalogEntry>, String> {
    #[cfg(not(windows))]
    {
        let _ = on_effect;
        Err("L’hôte VST3 est actuellement disponible dans la version Windows.".into())
    }

    #[cfg(windows)]
    {
        let mut effects = Vec::new();
        for plugin in vst3_list_plugins()? {
            let Ok(description) =
                plugin_parameters(plugin.path.clone(), BTreeMap::new(), None, true)
            else {
                continue;
            };
            let category = description.category.to_lowercase();
            if description.audio_inputs > 0
                && description.audio_outputs > 0
                && !category.contains("instrument")
                && !category.contains("generator")
            {
                let _ = on_effect.send(plugin.clone());
                effects.push(plugin);
            }
        }
        Ok(effects)
    }
}

#[tauri::command]
pub async fn vst3_plugin_parameters(
    path: String,
    parameters: BTreeMap<u32, f64>,
    plugin_state_b64: Option<String>,
    metadata_only: Option<bool>,
) -> Result<Vst3PluginDescription, String> {
    tauri::async_runtime::spawn_blocking(move || {
        plugin_parameters(
            path,
            parameters,
            plugin_state_b64,
            metadata_only.unwrap_or(false),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

fn plugin_parameters(
    path: String,
    parameters: BTreeMap<u32, f64>,
    plugin_state_b64: Option<String>,
    metadata_only: bool,
) -> Result<Vst3PluginDescription, String> {
    #[cfg(not(windows))]
    {
        let _ = (path, parameters, plugin_state_b64, metadata_only);
        Err("L’hôte VST3 est actuellement disponible dans la version Windows.".into())
    }

    #[cfg(windows)]
    {
        validate_plugin_parameters(&parameters)?;
        let path = plugin_path_in_scan_roots(&path)?;
        let response = run_worker(
            WorkerRequest {
                operation: if metadata_only {
                    "inspect_metadata"
                } else {
                    "inspect"
                }
                .into(),
                plugin_path: path.display().to_string(),
                parameters,
                sample_rate: 48_000,
                peak_ceiling_db: -1.0,
                plugin_state_b64,
                input_path: None,
                output_path: None,
                render_frames: 0,
                midi_notes: Vec::new(),
                midi_controllers: Vec::new(),
            },
            None,
        )?;
        response
            .response
            .plugin
            .ok_or_else(|| "Le plugin n’a fourni aucune information exploitable.".into())
    }
}

#[tauri::command]
pub async fn vst3_process_pcm(
    path: String,
    parameters: BTreeMap<u32, f64>,
    plugin_state_b64: Option<String>,
    sample_rate: u32,
    peak_ceiling_db: f32,
    pcm_le: Vec<u8>,
) -> Result<Vst3ProcessedPcm, String> {
    tauri::async_runtime::spawn_blocking(move || {
        process_pcm(
            path,
            parameters,
            plugin_state_b64,
            sample_rate,
            peak_ceiling_db,
            pcm_le,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

fn process_pcm(
    path: String,
    parameters: BTreeMap<u32, f64>,
    plugin_state_b64: Option<String>,
    sample_rate: u32,
    peak_ceiling_db: f32,
    pcm_le: Vec<u8>,
) -> Result<Vst3ProcessedPcm, String> {
    #[cfg(not(windows))]
    {
        let _ = (
            path,
            parameters,
            plugin_state_b64,
            sample_rate,
            peak_ceiling_db,
            pcm_le,
        );
        Err("L’hôte VST3 est actuellement disponible dans la version Windows.".into())
    }

    #[cfg(windows)]
    {
        let path = plugin_path_in_scan_roots(&path)?;
        if !(8_000..=192_000).contains(&sample_rate) {
            return Err("Fréquence d’échantillonnage non prise en charge.".into());
        }
        if pcm_le.is_empty() || pcm_le.len() > MAX_PCM_BYTES || !pcm_le.len().is_multiple_of(8) {
            return Err("Audio stéréo invalide ou trop volumineux pour le rendu VST3.".into());
        }
        validate_plugin_parameters(&parameters)?;
        let response = run_worker(
            WorkerRequest {
                operation: "process".into(),
                plugin_path: path.display().to_string(),
                parameters,
                sample_rate,
                peak_ceiling_db: peak_ceiling_db.clamp(-24.0, 0.0),
                plugin_state_b64,
                input_path: Some("input.pcm".into()),
                output_path: Some("output.pcm".into()),
                render_frames: 0,
                midi_notes: Vec::new(),
                midi_controllers: Vec::new(),
            },
            Some(&pcm_le),
        )?;
        let pcm_le = response
            .output_pcm
            .ok_or_else(|| "Le rendu VST3 n’a pas produit de résultat.".to_string())?;
        Ok(Vst3ProcessedPcm {
            pcm_le,
            peak_trim_db: response.response.peak_trim_db.unwrap_or(0.0),
            latency_samples: response.response.latency_samples.unwrap_or(0),
        })
    }
}

/// Render a score voice through an isolated VST3 instrument.
pub fn render_midi_pcm(
    path: String,
    parameters: BTreeMap<u32, f64>,
    plugin_state_b64: Option<String>,
    sample_rate: u32,
    render_frames: usize,
    midi_notes: Vec<Vst3MidiNote>,
    midi_controllers: Vec<Vst3MidiControllerFrame>,
) -> Result<Vec<u8>, String> {
    #[cfg(not(windows))]
    {
        let _ = (
            path,
            parameters,
            plugin_state_b64,
            sample_rate,
            render_frames,
            midi_notes,
            midi_controllers,
        );
        Err("L’hôte VST3 est actuellement disponible dans la version Windows.".into())
    }

    #[cfg(windows)]
    {
        let path = plugin_path_in_scan_roots(&path)?;
        if !(8_000..=192_000).contains(&sample_rate) {
            return Err("Fréquence d’échantillonnage non prise en charge.".into());
        }
        if render_frames == 0 || render_frames.saturating_mul(8) > MAX_PCM_BYTES {
            return Err("Durée de rendu VST3 invalide ou trop longue.".into());
        }
        if midi_notes.is_empty() || midi_notes.len() > 100_000 {
            return Err("La partition doit contenir entre 1 et 100 000 notes.".into());
        }
        if midi_notes.iter().any(|note| {
            note.pitch > 127
                || note.velocity > 127
                || note.channel > 15
                || note.start_frame >= note.end_frame
                || note.end_frame > render_frames as u64
        }) {
            return Err("La partition MIDI contient une note invalide.".into());
        }
        if midi_controllers.len() > 100_000
            || midi_controllers.iter().any(|event| {
                event.frame >= render_frames as u64 || !event.kind.valid(event.channel, event.value)
            })
        {
            return Err("La partition MIDI contient un contrôleur invalide.".into());
        }
        validate_plugin_parameters(&parameters)?;
        let response = run_worker(
            WorkerRequest {
                operation: "render_midi".into(),
                plugin_path: path.display().to_string(),
                parameters,
                sample_rate,
                peak_ceiling_db: -1.0,
                plugin_state_b64,
                input_path: None,
                output_path: Some("output.pcm".into()),
                render_frames,
                midi_notes,
                midi_controllers,
            },
            None,
        )?;
        response
            .output_pcm
            .ok_or_else(|| "Le rendu de l’instrument VST3 n’a produit aucun audio.".into())
    }
}

#[tauri::command]
pub async fn vst3_render_midi_pcm(
    plugin_path: String,
    parameters: BTreeMap<u32, f64>,
    plugin_state_b64: Option<String>,
    sample_rate: u32,
    render_frames: usize,
    midi_notes: Vec<Vst3MidiNote>,
    midi_controllers: Option<Vec<Vst3MidiControllerFrame>>,
) -> Result<tauri::ipc::Response, String> {
    let pcm = tokio::task::spawn_blocking(move || {
        render_midi_pcm(
            plugin_path,
            parameters,
            plugin_state_b64,
            sample_rate,
            render_frames,
            midi_notes,
            midi_controllers.unwrap_or_default(),
        )
    })
    .await
    .map_err(|error| format!("Le rendu MIDI s’est arrêté : {error}"))??;
    Ok(tauri::ipc::Response::new(pcm))
}

#[tauri::command]
pub async fn vst3_open_plugin_editor(
    path: String,
    parameters: BTreeMap<u32, f64>,
    plugin_state_b64: Option<String>,
) -> Result<Vst3EditorResult, String> {
    #[cfg(not(windows))]
    {
        let _ = (path, parameters, plugin_state_b64);
        Err("L’éditeur VST3 natif est actuellement disponible dans la version Windows.".into())
    }

    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(move || run_editor_worker(path, parameters, plugin_state_b64))
            .await
            .map_err(|e| format!("L’hôte de l’éditeur VST3 s’est arrêté : {e}"))?
    }
}

#[cfg(windows)]
fn run_worker(request: WorkerRequest, input: Option<&[u8]>) -> Result<WorkerExecution, String> {
    let temp_root = std::env::temp_dir();
    let work_dir = temp_root.join(format!("song-maker-vst3-{}", uuid::Uuid::new_v4()));
    if !work_dir.starts_with(&temp_root) {
        return Err("Dossier temporaire VST3 invalide.".into());
    }
    std::fs::create_dir(&work_dir).map_err(|e| format!("Dossier temporaire VST3 : {e}"))?;
    let result = run_worker_in_dir(request, input, &work_dir);
    let _ = std::fs::remove_dir_all(&work_dir);
    result
}

#[cfg(windows)]
fn run_worker_in_dir(
    mut request: WorkerRequest,
    input: Option<&[u8]>,
    work_dir: &Path,
) -> Result<WorkerExecution, String> {
    let compatibility = InsertCompatibility::for_path(Path::new(&request.plugin_path));
    let timeout = if compatibility == InsertCompatibility::AmpliTube
        && matches!(request.operation.as_str(), "inspect" | "inspect_metadata")
    {
        Duration::from_secs(45)
    } else {
        worker_timeout(&request.operation)
    };
    if let Some(input) = input {
        let input_path = work_dir.join("input.pcm");
        std::fs::write(&input_path, input).map_err(|e| format!("Préparation de l’audio : {e}"))?;
        request.input_path = Some(input_path.display().to_string());
    }
    if input.is_some() || request.operation == "render_midi" {
        request.output_path = Some(work_dir.join("output.pcm").display().to_string());
    }
    let request_path = work_dir.join("request.json");
    let response_path = work_dir.join("response.json");
    let request_bytes = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
    std::fs::write(&request_path, request_bytes).map_err(|e| e.to_string())?;

    let exe =
        std::env::current_exe().map_err(|e| format!("Exécutable Song Maker introuvable : {e}"))?;
    let mut command = Command::new(exe);
    command
        .arg("--vst3-host-worker")
        .arg(&request_path)
        .arg(&response_path)
        .current_dir(work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    crate::process_utils::configure_no_window(&mut command);
    let mut child = command
        .spawn()
        .map_err(|e| format!("Impossible de démarrer l’hôte VST3 isolé : {e}"))?;
    let status = wait_for_worker_child(&mut child, timeout)?;
    let response_bytes = std::fs::read(&response_path).map_err(|_| {
        format!(
            "Le processus VST3 isolé s’est arrêté sans résultat (code {}). Song Maker est resté actif.",
            status.code().map_or_else(|| "inconnu".into(), |c| c.to_string())
        )
    })?;
    let mut response: WorkerResponse = serde_json::from_slice(&response_bytes)
        .map_err(|e| format!("Réponse de l’hôte VST3 invalide : {e}"))?;
    if !response.ok {
        return Err(response
            .error
            .take()
            .unwrap_or_else(|| "Échec du plugin VST3.".into()));
    }
    let output_pcm = (input.is_some() || request.operation == "render_midi")
        .then(|| {
            std::fs::read(work_dir.join("output.pcm"))
                .map_err(|e| format!("Audio VST3 manquant : {e}"))
        })
        .transpose()?;
    Ok(WorkerExecution {
        response,
        output_pcm,
    })
}

#[cfg(windows)]
fn worker_timeout(operation: &str) -> Duration {
    if matches!(operation, "inspect" | "inspect_metadata") {
        INSPECT_TIMEOUT
    } else {
        WORKER_TIMEOUT
    }
}

#[cfg(windows)]
fn wait_for_worker_child(child: &mut Child, timeout: Duration) -> Result<ExitStatus, String> {
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            return Ok(status);
        }
        if started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(
                "Le plugin VST3 a dépassé le délai de réponse; Song Maker est resté actif.".into(),
            );
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(all(test, windows))]
mod worker_timeout_tests {
    use super::{wait_for_worker_child, worker_timeout};
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const CHILD_MARKER: &str = "SONG_MAKER_VST3_TIMEOUT_TEST_CHILD";
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const TEST_NAME: &str =
        "vst3_host::worker_timeout_tests::wait_for_worker_child_kills_hung_child";

    #[test]
    fn plugin_inspection_uses_a_short_timeout() {
        assert_eq!(worker_timeout("inspect"), Duration::from_secs(8));
        assert_eq!(worker_timeout("inspect_metadata"), Duration::from_secs(8));
        assert_eq!(worker_timeout("process"), Duration::from_secs(300));
    }

    #[test]
    fn wait_for_worker_child_kills_hung_child() {
        if std::env::var_os(CHILD_MARKER).is_some() {
            loop {
                std::thread::sleep(Duration::from_secs(30));
            }
        }

        let executable = std::env::current_exe().expect("current test executable");
        let mut command = Command::new(executable);
        command
            .args(["--exact", TEST_NAME, "--nocapture"])
            .env(CHILD_MARKER, "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);

        let mut child = command.spawn().expect("start hung worker fixture");
        let started = Instant::now();
        let error = wait_for_worker_child(&mut child, Duration::from_millis(250))
            .expect_err("hung child should hit the timeout");

        assert!(error.contains("dépassé le délai de réponse"));
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(
            child.try_wait().expect("check child exit status").is_some(),
            "timed-out VST3 worker should be reaped"
        );
    }
}

/// Entry point called by `main` before the Tauri window is created.
pub fn worker_exit(request_path: &str, response_path: &str) -> i32 {
    #[cfg(not(windows))]
    {
        let _ = request_path;
        let response = error_response("L’hôte VST3 est uniquement compilé pour Windows.");
        let _ = std::fs::write(
            response_path,
            serde_json::to_vec(&response).unwrap_or_default(),
        );
        2
    }

    #[cfg(windows)]
    {
        let result = std::fs::read(request_path)
            .map_err(|e| format!("Lecture de la requête VST3 impossible : {e}"))
            .and_then(|bytes| {
                serde_json::from_slice::<WorkerRequest>(&bytes).map_err(|e| e.to_string())
            })
            .and_then(run_worker_request);
        let response = match result {
            Ok(response) => response,
            Err(error) => error_response(error),
        };
        if let Err(error) = std::fs::write(
            response_path,
            serde_json::to_vec(&response).unwrap_or_default(),
        ) {
            eprintln!("Réponse VST3 impossible : {error}");
            return 2;
        }
        if response.ok {
            0
        } else {
            1
        }
    }
}

/// Entry point for the isolated native plugin-editor process.
pub fn editor_worker_exit(request_path: &str, response_path: &str) -> i32 {
    #[cfg(not(windows))]
    {
        let _ = request_path;
        let response = EditorWorkerResponse {
            ok: false,
            error: Some("L’éditeur VST3 natif est uniquement compilé pour Windows.".into()),
            parameters: BTreeMap::new(),
            plugin_state_b64: None,
        };
        let _ = std::fs::write(
            response_path,
            serde_json::to_vec(&response).unwrap_or_default(),
        );
        2
    }

    #[cfg(windows)]
    {
        let result = std::fs::read(request_path)
            .map_err(|e| format!("Lecture de la requête éditeur impossible : {e}"))
            .and_then(|bytes| {
                serde_json::from_slice::<EditorWorkerRequest>(&bytes).map_err(|e| e.to_string())
            })
            .and_then(|request| {
                run_editor_window(request, || {
                    println!("{{\"ok\":true}}");
                    let _ = std::io::Write::flush(&mut std::io::stdout());
                })
            });
        let response = match result {
            Ok(response) => response,
            Err(error) => EditorWorkerResponse {
                ok: false,
                error: Some(error),
                parameters: BTreeMap::new(),
                plugin_state_b64: None,
            },
        };
        let bytes = serde_json::to_vec(&response).unwrap_or_default();
        if let Err(error) = std::fs::write(response_path, bytes) {
            eprintln!("État de l’éditeur VST3 impossible à sauvegarder : {error}");
            return 2;
        }
        if !response.ok {
            println!("{}", serde_json::to_string(&response).unwrap_or_default());
            let _ = std::io::Write::flush(&mut std::io::stdout());
        }
        if response.ok {
            0
        } else {
            1
        }
    }
}

#[cfg(windows)]
fn run_editor_worker(
    path: String,
    parameters: BTreeMap<u32, f64>,
    plugin_state_b64: Option<String>,
) -> Result<Vst3EditorResult, String> {
    validate_plugin_parameters(&parameters)?;
    if let Some(state_b64) = plugin_state_b64.as_deref() {
        let state = base64::engine::general_purpose::STANDARD
            .decode(state_b64)
            .map_err(|e| format!("État du plugin VST3 illisible : {e}"))?;
        if state.len() > MAX_PLUGIN_STATE_BYTES {
            return Err("L’état du plugin VST3 dépasse la taille maximale autorisée.".into());
        }
    }
    let plugin_path = plugin_path_in_scan_roots(&path)?;
    let temp_root = std::env::temp_dir();
    let work_dir = temp_root.join(format!("song-maker-vst3-editor-{}", uuid::Uuid::new_v4()));
    if !work_dir.starts_with(&temp_root) {
        return Err("Dossier temporaire VST3 invalide.".into());
    }
    std::fs::create_dir(&work_dir).map_err(|e| format!("Dossier temporaire VST3 : {e}"))?;
    let result = run_editor_worker_in_dir(
        EditorWorkerRequest {
            plugin_path: plugin_path.display().to_string(),
            parameters,
            plugin_state_b64,
        },
        &work_dir,
    );
    let _ = std::fs::remove_dir_all(&work_dir);
    result
}

#[cfg(windows)]
fn run_editor_worker_in_dir(
    request: EditorWorkerRequest,
    work_dir: &Path,
) -> Result<Vst3EditorResult, String> {
    use std::io::BufRead;

    let request_path = work_dir.join("request.json");
    let response_path = work_dir.join("response.json");
    std::fs::write(
        &request_path,
        serde_json::to_vec(&request).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("Écriture de la requête éditeur impossible : {e}"))?;

    let exe =
        std::env::current_exe().map_err(|e| format!("Exécutable Song Maker introuvable : {e}"))?;
    let mut command = Command::new(exe);
    command
        .arg("--vst3-editor-worker")
        .arg(&request_path)
        .arg(&response_path)
        .current_dir(work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::process_utils::configure_no_window(&mut command);
    let mut child = command
        .spawn()
        .map_err(|e| format!("Impossible de démarrer l’éditeur VST3 isolé : {e}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or("La sortie de l’éditeur VST3 est indisponible.")?;
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let result = std::io::BufReader::new(stdout)
            .read_line(&mut line)
            .map(|_| line);
        let _ = ready_tx.send(result);
    });
    let startup = match ready_rx.recv_timeout(EDITOR_START_TIMEOUT) {
        Ok(Ok(line)) if line.trim().is_empty() => {
            let status = child.wait().ok();
            let exit_code = status
                .as_ref()
                .and_then(std::process::ExitStatus::code)
                .map_or_else(|| "inconnu".to_string(), |code| code.to_string());
            eprintln!("L’éditeur VST3 s’est fermé avant son ouverture (code {exit_code}).");
            return Err("Le plugin VST3 s’est fermé avant l’ouverture de son interface. Vérifiez qu’il est compatible et correctement installé. Song Maker est resté ouvert.".into());
        }
        Ok(Ok(line)) => match serde_json::from_str::<EditorWorkerResponse>(line.trim()) {
            Ok(response) => response,
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Le plugin VST3 a renvoyé une réponse invalide avant l’ouverture de son interface. Song Maker est resté actif.".into());
            }
        },
        Ok(Err(error)) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "Lecture de l’état de l’éditeur impossible : {error}"
            ));
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(
                "Le plugin VST3 n’a pas ouvert son interface dans le délai prévu; Song Maker est resté actif."
                    .into(),
            );
        }
    };
    if !startup.ok {
        let _ = child.wait();
        return Err(startup
            .error
            .unwrap_or_else(|| "Impossible d’ouvrir l’interface du plugin VST3.".into()));
    }

    let started = Instant::now();
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|e| format!("Surveillance de l’éditeur VST3 impossible : {e}"))?
        {
            if !status.success() && !response_path.exists() {
                return Err(format!(
                    "L’éditeur VST3 s’est fermé sans sauvegarder son état (code {}). Song Maker est resté actif.",
                    status.code().map_or_else(|| "inconnu".into(), |c| c.to_string())
                ));
            }
            break;
        }
        if started.elapsed() >= EDITOR_MAX_DURATION {
            let _ = child.kill();
            let _ = child.wait();
            return Err(
                "La fenêtre de l’éditeur VST3 a dépassé la durée maximale et a été fermée.".into(),
            );
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let bytes = std::fs::read(response_path)
        .map_err(|e| format!("État de l’éditeur VST3 manquant : {e}"))?;
    let mut response: EditorWorkerResponse =
        serde_json::from_slice(&bytes).map_err(|e| format!("État VST3 invalide : {e}"))?;
    if !response.ok {
        return Err(response
            .error
            .take()
            .unwrap_or_else(|| "Échec de l’éditeur VST3.".into()));
    }
    if let Some(state_b64) = response.plugin_state_b64.as_deref() {
        let state = base64::engine::general_purpose::STANDARD
            .decode(state_b64)
            .map_err(|e| format!("État du plugin VST3 illisible : {e}"))?;
        if state.len() > MAX_PLUGIN_STATE_BYTES {
            return Err("L’état du plugin VST3 dépasse la taille maximale autorisée.".into());
        }
    }
    Ok(Vst3EditorResult {
        parameters: response.parameters,
        plugin_state_b64: response.plugin_state_b64,
    })
}

#[cfg(windows)]
fn run_editor_window(
    request: EditorWorkerRequest,
    mut on_ready: impl FnMut(),
) -> Result<EditorWorkerResponse, String> {
    use std::sync::{Arc, Mutex};
    use vst3_host::PluginWindow;

    // VST3 editors may use OLE for clipboard, drag-and-drop, and native Windows
    // services. Initialize it on the same thread that creates the HWND and calls
    // IPlugView::attached(), then keep it alive until the plugin view is detached
    // and the plugin instance has been dropped.
    let _ole_apartment = OleApartment::initialize()?;

    validate_plugin_parameters(&request.parameters)?;
    let plugin_path = plugin_path_in_scan_roots(&request.plugin_path)?;
    let mut plugin =
        vst3_host::simple::load_plugin_with_settings(&plugin_path, 48_000.0, SAMPLE_BLOCK)
            .map_err(|e| format!("Chargement du plugin impossible : {e}"))?;
    if let Some(state_b64) = request.plugin_state_b64.as_deref() {
        let state = base64::engine::general_purpose::STANDARD
            .decode(state_b64)
            .map_err(|e| format!("État du plugin VST3 illisible : {e}"))?;
        if state.len() > MAX_PLUGIN_STATE_BYTES {
            return Err("L’état du plugin VST3 dépasse la taille maximale autorisée.".into());
        }
        plugin
            .load_state(&state)
            .map_err(|e| format!("Restauration de l’état du plugin impossible : {e}"))?;
    }
    for (id, value) in &request.parameters {
        plugin
            .set_parameter(*id, *value)
            .map_err(|e| format!("Réglage VST3 impossible : {e}"))?;
    }

    let plugin = Arc::new(Mutex::new(plugin));
    let mut window = PluginWindow::new(Arc::clone(&plugin));
    window
        .open()
        .map_err(|e| format!("Ouverture de l’interface du plugin impossible : {e}"))?;
    on_ready();

    while !window.closed_by_user() {
        pump_plugin_messages();
        window
            .service_platform_events()
            .map_err(|e| format!("Gestion de la fenêtre du plugin impossible : {e}"))?;
        std::thread::sleep(Duration::from_millis(10));
    }
    window.close();

    let instance = plugin.lock().unwrap_or_else(|poison| poison.into_inner());
    let parameters = instance
        .get_parameters()
        .map_err(|e| format!("Lecture des réglages du plugin impossible : {e}"))?
        .into_iter()
        .map(|parameter| (parameter.id, parameter.value))
        .collect();
    let state = instance
        .save_state()
        .map_err(|e| format!("Sauvegarde de l’état du plugin impossible : {e}"))?;
    if state.len() > MAX_PLUGIN_STATE_BYTES {
        return Err("L’état du plugin VST3 dépasse la taille maximale autorisée.".into());
    }
    let exit_with_plugin = worker_exit_with_plugin(&instance);
    drop(instance);
    drop(window);
    if exit_with_plugin {
        // The view has been detached and its state captured. This single-use
        // process exits as soon as the response has been written.
        std::mem::forget(plugin);
    }
    Ok(EditorWorkerResponse {
        ok: true,
        error: None,
        parameters,
        plugin_state_b64: Some(base64::engine::general_purpose::STANDARD.encode(state)),
    })
}

#[cfg(windows)]
struct OleApartment;

#[cfg(windows)]
impl OleApartment {
    fn initialize() -> Result<Self, String> {
        use windows_sys::Win32::System::Ole::OleInitialize;

        // OleInitialize selects the single-threaded apartment expected by native
        // UI frameworks. Both S_OK and S_FALSE are successful and need a matching
        // OleUninitialize; negative HRESULTs indicate a conflicting/failed setup.
        let result = unsafe { OleInitialize(std::ptr::null()) };
        if result < 0 {
            return Err(format!(
                "Initialisation de l’environnement Windows du plugin impossible (HRESULT 0x{:08X}).",
                result as u32
            ));
        }
        Ok(Self)
    }
}

#[cfg(windows)]
impl Drop for OleApartment {
    fn drop(&mut self) {
        use windows_sys::Win32::System::Ole::OleUninitialize;

        unsafe { OleUninitialize() };
    }
}

#[cfg(windows)]
fn pump_plugin_messages() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, PeekMessageW, TranslateMessage, MSG, PM_REMOVE,
    };

    unsafe {
        let mut message: MSG = std::mem::zeroed();
        while PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InsertCompatibility {
    Standard,
    AmpliTube,
    LegacyTRackS,
}

#[cfg(any(windows, test))]
impl InsertCompatibility {
    pub(crate) fn for_path(path: &Path) -> Self {
        let Some(name) = path.file_stem().and_then(|name| name.to_str()) else {
            return Self::Standard;
        };
        if name.eq_ignore_ascii_case("AmpliTube 5") {
            Self::AmpliTube
        } else if name
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("TR5 "))
        {
            Self::LegacyTRackS
        } else {
            Self::Standard
        }
    }
}

#[cfg(windows)]
fn worker_exit_with_plugin(plugin: &vst3_host::Plugin) -> bool {
    let info = plugin.info();
    info.vendor == "IK Multimedia"
        && info
            .uid
            .eq_ignore_ascii_case("56535441746235616D706C6974756265")
}

#[cfg(windows)]
fn run_worker_request(request: WorkerRequest) -> Result<WorkerResponse, String> {
    validate_plugin_parameters(&request.parameters)?;
    let legacy_tr5 = request.operation == "process"
        && InsertCompatibility::for_path(Path::new(&request.plugin_path))
            == InsertCompatibility::LegacyTRackS;
    // T-RackS 5 uses Windows messages to finish initializing its audio engine,
    // even when the plug-in has no editor open.
    let _ole_apartment = if legacy_tr5 {
        let apartment = OleApartment::initialize()?;
        pump_plugin_messages();
        Some(apartment)
    } else {
        None
    };
    let mut plugin = vst3_host::simple::load_plugin_with_settings(
        &request.plugin_path,
        f64::from(request.sample_rate.max(8_000)),
        SAMPLE_BLOCK,
    )
    .map_err(|e| format!("Chargement du plugin impossible : {e}"))?;
    let result = process_worker_request(request, &mut plugin, legacy_tr5);
    if worker_exit_with_plugin(&plugin) {
        // AmpliTube 5 can fault during its final COM release, even after
        // successful termination. Let Windows reclaim it on process exit
        // so the caller still receives the fully computed result.
        std::mem::forget(plugin);
    }
    result
}

#[cfg(windows)]
fn process_worker_request(
    request: WorkerRequest,
    plugin: &mut vst3_host::Plugin,
    legacy_tr5: bool,
) -> Result<WorkerResponse, String> {
    let info = plugin.info().clone();

    if let Some(state_b64) = request.plugin_state_b64.as_deref() {
        let state = base64::engine::general_purpose::STANDARD
            .decode(state_b64)
            .map_err(|e| format!("État du plugin VST3 illisible : {e}"))?;
        if state.len() > MAX_PLUGIN_STATE_BYTES {
            return Err("L’état du plugin VST3 dépasse la taille maximale autorisée.".into());
        }
        plugin
            .load_state(&state)
            .map_err(|e| format!("Restauration de l’état du plugin impossible : {e}"))?;
    }

    if matches!(request.operation.as_str(), "inspect" | "inspect_metadata") {
        let parameters = if request.operation == "inspect" {
            let parameters = plugin
                .get_parameters()
                .map_err(|e| format!("Lecture des réglages du plugin impossible : {e}"))?;
            if parameters.len() > MAX_PLUGIN_PARAMETER_COUNT {
                return Err(format!(
                    "Ce plugin expose plus de {MAX_PLUGIN_PARAMETER_COUNT} réglages VST3 pris en charge."
                ));
            }
            parameters
                .into_iter()
                .map(|p| {
                    let value = request.parameters.get(&p.id).copied().unwrap_or(p.value);
                    Vst3ParameterInfo {
                        id: p.id,
                        name: p.name,
                        value,
                        default_value: p.default,
                        unit: p.unit,
                        step_count: p.step_count,
                        can_automate: p.can_automate,
                        read_only: p.is_read_only,
                        bypass: p.is_bypass,
                        formatted_value: plugin
                            .format_parameter(p.id, value)
                            .unwrap_or_else(|_| format!("{value:.3}")),
                    }
                })
                .collect()
        } else {
            Vec::new()
        };
        return Ok(WorkerResponse {
            ok: true,
            error: None,
            plugin: Some(Vst3PluginDescription {
                path: info.path.display().to_string(),
                name: info.name,
                vendor: info.vendor,
                version: info.version,
                category: info.category,
                audio_inputs: info.audio_inputs,
                audio_outputs: info.audio_outputs,
                has_midi_input: info.has_midi_input,
                parameters,
            }),
            peak_trim_db: None,
            latency_samples: None,
            plugin_state_b64: None,
        });
    }
    if request.operation == "render_midi" {
        if !info.has_midi_input
            || info.audio_outputs == 0
            || !info.category.to_lowercase().contains("instrument")
        {
            return Err(
                "Ce plugin n’est pas un instrument VST3 compatible avec une partition MIDI.".into(),
            );
        }
        if request.render_frames == 0
            || request.render_frames.saturating_mul(8) > MAX_PCM_BYTES
            || request.midi_notes.is_empty()
            || request.midi_notes.len() > 100_000
        {
            return Err("Durée ou partition invalide pour le rendu VST3.".into());
        }
        let (_, output_bus) = configure_audio_buses(plugin, false)?;
        for (id, value) in &request.parameters {
            if !value.is_finite() || !(0.0..=1.0).contains(value) {
                return Err(format!("Valeur de paramètre invalide pour {id}."));
            }
            plugin
                .set_parameter(*id, *value)
                .map_err(|e| format!("Réglage VST3 impossible : {e}"))?;
        }
        let output_path = request
            .output_path
            .as_deref()
            .ok_or("Audio de sortie manquant.")?;
        plugin
            .start_processing()
            .map_err(|e| format!("Démarrage de l’instrument VST3 impossible : {e}"))?;
        let process_result = render_midi_blocks(
            plugin,
            &request.midi_notes,
            &request.midi_controllers,
            request.render_frames,
            output_bus,
        );
        let _ = plugin.stop_processing();
        let output = process_result?;
        std::fs::write(output_path, output)
            .map_err(|e| format!("Écriture du rendu VST3 impossible : {e}"))?;
        return Ok(WorkerResponse {
            ok: true,
            error: None,
            plugin: None,
            peak_trim_db: Some(0.0),
            latency_samples: None,
            plugin_state_b64: None,
        });
    }
    if request.operation != "process" {
        return Err("Opération VST3 inconnue.".into());
    }
    if info.audio_inputs == 0
        || info.audio_outputs == 0
        || info.category.to_lowercase().contains("instrument")
    {
        return Err("Sélectionnez un effet audio VST3 avec une entrée audio.".into());
    }
    let input_path = request
        .input_path
        .as_deref()
        .ok_or("Audio source manquant.")?;
    let output_path = request
        .output_path
        .as_deref()
        .ok_or("Audio de sortie manquant.")?;
    let input = std::fs::read(input_path).map_err(|e| format!("Lecture audio impossible : {e}"))?;
    if input.is_empty() || !input.len().is_multiple_of(8) {
        return Err("Audio stéréo source invalide.".into());
    }
    let frame_count = input.len() / 8;
    if frame_count.saturating_mul(8) > MAX_PCM_BYTES {
        return Err("Audio trop long pour le rendu VST3.".into());
    }
    let (input_bus, output_bus) = configure_audio_buses(plugin, true)?;
    for (id, value) in &request.parameters {
        if !value.is_finite() || !(0.0..=1.0).contains(value) {
            return Err(format!("Valeur de paramètre invalide pour {id}."));
        }
        plugin
            .set_parameter(*id, *value)
            .map_err(|e| format!("Réglage VST3 impossible : {e}"))?;
    }
    plugin
        .start_processing()
        .map_err(|e| format!("Démarrage du traitement VST3 impossible : {e}"))?;
    let latency = plugin.latency_samples() as usize;
    let process_result = if latency > request.sample_rate as usize * 2 {
        Err("La compensation de cet effet dépasse deux secondes.".into())
    } else {
        process_blocks(
            plugin,
            &input,
            frame_count,
            latency,
            input_bus,
            output_bus,
            legacy_tr5,
        )
    };
    let _ = plugin.stop_processing();
    let mut output = process_result?;
    if legacy_tr5 && legacy_effect_returned_silence(&input, &output) {
        return Err(format!(
            "{} a renvoyé un signal silencieux sur ce passage. Désactivez cet insert pour écouter ou exporter la piste, ou vérifiez son installation dans T-RackS 5.",
            info.name
        ));
    }

    let ceiling = 10.0f32.powf(request.peak_ceiling_db.clamp(-24.0, 0.0) / 20.0);
    let peak = output
        .chunks_exact(4)
        .map(|bytes| f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]).abs())
        .fold(0.0f32, f32::max);
    let peak_trim_db = if peak > ceiling && peak > 0.0 {
        let trim = ceiling / peak;
        for bytes in output.chunks_exact_mut(4) {
            let sample = f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) * trim;
            bytes.copy_from_slice(&sample.to_le_bytes());
        }
        20.0 * trim.log10()
    } else {
        0.0
    };
    std::fs::write(output_path, output)
        .map_err(|e| format!("Écriture du rendu VST3 impossible : {e}"))?;
    Ok(WorkerResponse {
        ok: true,
        error: None,
        plugin: None,
        peak_trim_db: Some(peak_trim_db),
        latency_samples: Some(latency as u32),
        plugin_state_b64: None,
    })
}

#[cfg(any(windows, test))]
fn legacy_effect_returned_silence(input: &[u8], output: &[u8]) -> bool {
    fn samples(bytes: &[u8]) -> impl Iterator<Item = f32> + '_ {
        bytes
            .chunks_exact(4)
            .map(|bytes| f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }
    samples(input).any(|value| value.abs() > 0.0001) && samples(output).all(|value| value == 0.0)
}

#[cfg(test)]
mod insert_compatibility_tests {
    use super::*;

    #[test]
    fn isolates_legacy_effects_and_amplitube_but_not_their_modern_counterparts() {
        assert_eq!(
            InsertCompatibility::for_path(Path::new("tr5 CSR Room.vst3")),
            InsertCompatibility::LegacyTRackS
        );
        assert_eq!(
            InsertCompatibility::for_path(Path::new("AmpliTube 5.vst3")),
            InsertCompatibility::AmpliTube
        );
        assert_eq!(
            InsertCompatibility::for_path(Path::new("CSR Room v6.vst3")),
            InsertCompatibility::Standard
        );
    }

    #[test]
    fn reports_silence_only_when_there_is_audible_input_and_no_output() {
        let silence = 0.0_f32.to_le_bytes();
        let audible = 0.1_f32.to_le_bytes();
        assert!(legacy_effect_returned_silence(&audible, &silence));
        assert!(!legacy_effect_returned_silence(&silence, &silence));
        assert!(!legacy_effect_returned_silence(&audible, &audible));
    }
}

#[cfg(windows)]
fn render_midi_blocks(
    plugin: &mut vst3_host::Plugin,
    notes: &[Vst3MidiNote],
    controllers: &[Vst3MidiControllerFrame],
    frame_count: usize,
    output_bus: AudioBusSelection,
) -> Result<Vec<u8>, String> {
    use vst3_host::midi::{MidiChannel, MidiEvent};
    let mut audio = plugin
        .create_bus_audio_buffers(SAMPLE_BLOCK)
        .map_err(|e| format!("Préparation des bus audio de l’instrument impossible : {e}"))?;

    let mut events = Vec::with_capacity(notes.len() * 2 + controllers.len());
    for controller in controllers {
        let channel = MidiChannel::from_index(controller.channel).ok_or("Canal MIDI invalide.")?;
        events.push((
            controller.frame,
            0,
            controller.kind.event(channel, controller.value),
        ));
    }
    for note in notes {
        let channel = MidiChannel::from_index(note.channel).ok_or("Canal MIDI invalide.")?;
        events.push((
            note.start_frame,
            2,
            MidiEvent::NoteOn {
                channel,
                note: note.pitch,
                velocity: note.velocity,
            },
        ));
        events.push((
            note.end_frame,
            1,
            MidiEvent::NoteOff {
                channel,
                note: note.pitch,
                velocity: 0,
            },
        ));
    }
    events.sort_by_key(|(frame, order, _)| (*frame, *order));

    let mut output = vec![0u8; frame_count * 8];
    let mut event_index = 0usize;
    let mut frame_offset = 0usize;
    while frame_offset < frame_count {
        let frames = (frame_count - frame_offset).min(SAMPLE_BLOCK);
        let block_end = frame_offset + frames;
        audio.clear();
        while let Some((event_frame, _, event)) = events.get(event_index).copied() {
            if event_frame >= block_end as u64 {
                break;
            }
            if event_frame < frame_offset as u64 {
                event_index += 1;
                continue;
            }
            plugin
                .send_midi_event_at(event, (event_frame - frame_offset as u64) as i32)
                .map_err(|e| format!("Envoi MIDI au plugin VST3 impossible : {e}"))?;
            event_index += 1;
        }
        plugin
            .process_bus_audio(&mut audio)
            .map_err(|e| format!("Instrument VST3 en erreur : {e}"))?;
        let channels = &audio.outputs[output_bus.0].channels;
        if output_bus.1 == 1 {
            for (i, sample) in channels[0].iter().copied().take(frames).enumerate() {
                write_stereo_frame(
                    &mut output,
                    frame_offset + i,
                    mono_to_stereo(sample),
                    "L’instrument VST3 a produit un échantillon invalide.",
                )?;
            }
        } else {
            for (i, (left, right)) in channels[0]
                .iter()
                .copied()
                .zip(channels[1].iter().copied())
                .take(frames)
                .enumerate()
            {
                write_stereo_frame(
                    &mut output,
                    frame_offset + i,
                    (left, right),
                    "L’instrument VST3 a produit un échantillon invalide.",
                )?;
            }
        }
        frame_offset = block_end;
    }
    Ok(output)
}

#[cfg(windows)]
fn process_blocks(
    plugin: &mut vst3_host::Plugin,
    input: &[u8],
    frame_count: usize,
    latency: usize,
    input_bus: AudioBusSelection,
    output_bus: AudioBusSelection,
    pump_messages: bool,
) -> Result<Vec<u8>, String> {
    let mut audio = plugin
        .create_bus_audio_buffers(SAMPLE_BLOCK)
        .map_err(|e| format!("Préparation des bus audio du plugin impossible : {e}"))?;
    let mut output = vec![0u8; input.len()];
    let mut frame_offset = 0usize;
    let process_frames = frame_count + latency;
    while frame_offset < process_frames {
        if pump_messages {
            pump_plugin_messages();
        }
        let frames = (process_frames - frame_offset).min(SAMPLE_BLOCK);
        audio.clear();
        for i in 0..frame_count.saturating_sub(frame_offset).min(frames) {
            let base = (frame_offset + i) * 8;
            let left = f32::from_le_bytes(input[base..base + 4].try_into().unwrap());
            let right = f32::from_le_bytes(input[base + 4..base + 8].try_into().unwrap());
            let channels = &mut audio.inputs[input_bus.0].channels;
            if input_bus.1 == 1 {
                channels[0][i] = stereo_to_mono(left, right);
            } else {
                channels[0][i] = left;
                channels[1][i] = right;
            }
        }
        plugin
            .process_bus_audio(&mut audio)
            .map_err(|e| format!("Plugin VST3 en erreur : {e}"))?;
        let channels = &audio.outputs[output_bus.0].channels;
        let skip = latency.saturating_sub(frame_offset).min(frames);
        for (i, left) in channels[0]
            .iter()
            .copied()
            .enumerate()
            .take(frames)
            .skip(skip)
        {
            let stereo = if output_bus.1 == 1 {
                mono_to_stereo(left)
            } else {
                (left, channels[1][i])
            };
            write_stereo_frame(
                &mut output,
                frame_offset + i - latency,
                stereo,
                "Le plugin VST3 a produit un échantillon invalide.",
            )?;
        }
        frame_offset += frames;
    }
    Ok(output)
}

#[cfg(windows)]
pub(crate) fn configure_audio_buses(
    plugin: &mut vst3_host::Plugin,
    requires_input: bool,
) -> Result<(AudioBusSelection, AudioBusSelection), String> {
    use vst3_host::audio::{BusDirection, MediaType, SpeakerArrangement};

    let arrangements = plugin
        .bus_arrangements()
        .map_err(|e| format!("Lecture des configurations de bus VST3 impossible : {e}"))?;
    let mut inputs = arrangements.inputs;
    let mut outputs = arrangements.outputs;
    if let Some(main_input) = inputs.first_mut() {
        *main_input = SpeakerArrangement::STEREO;
    }
    if let Some(main_output) = outputs.first_mut() {
        *main_output = SpeakerArrangement::STEREO;
    }
    // Some plugins reject the preferred stereo layout. Keep their actual layout and
    // validate it below rather than failing to load a plugin that can still run mono.
    let _ = plugin.set_bus_arrangements(&inputs, &outputs);
    // DEFAULT_ACTIVE is a plugin preference, not a substitute for the host
    // activating the primary buses it will process (TR5 leaves them inactive).
    if requires_input && !inputs.is_empty() {
        plugin
            .set_bus_active(MediaType::Audio, BusDirection::Input, 0, true)
            .map_err(|error| format!("Activation de l’entrée audio VST3 impossible : {error}"))?;
    } else if !requires_input {
        if !plugin.info().has_midi_input {
            return Err("Cet instrument VST3 ne reçoit pas de notes MIDI.".into());
        }
        plugin
            .set_bus_active(MediaType::Event, BusDirection::Input, 0, true)
            .map_err(|error| format!("Activation de l’entrée MIDI VST3 impossible : {error}"))?;
    }
    if !outputs.is_empty() {
        plugin
            .set_bus_active(MediaType::Audio, BusDirection::Output, 0, true)
            .map_err(|error| format!("Activation de la sortie audio VST3 impossible : {error}"))?;
    }
    let layout = plugin
        .audio_bus_layout()
        .map_err(|e| format!("Lecture de la disposition audio VST3 impossible : {e}"))?;
    let input = if requires_input {
        Some(main_audio_bus(&layout.inputs, "entrée")?)
    } else {
        None
    };
    let output = main_audio_bus(&layout.outputs, "sortie")?;
    Ok((input.unwrap_or((0, 0)), output))
}

#[cfg(windows)]
fn main_audio_bus(
    buses: &[vst3_host::audio::AudioBusConfig],
    direction: &str,
) -> Result<AudioBusSelection, String> {
    let (index, bus) = buses
        .iter()
        .enumerate()
        .find(|(_, bus)| bus.active && bus.channel_count > 0)
        .ok_or_else(|| format!("Le plugin VST3 n’expose aucun bus audio actif en {direction}."))?;
    if !(1..=2).contains(&bus.channel_count) {
        return Err(format!(
            "Le bus audio VST3 principal en {direction} expose {} canaux ; Song Maker prend en charge le mono et la stéréo.",
            bus.channel_count
        ));
    }
    Ok((index, bus.channel_count))
}

#[cfg(any(windows, test))]
fn stereo_to_mono(left: f32, right: f32) -> f32 {
    (left + right) * 0.5
}

#[cfg(any(windows, test))]
fn mono_to_stereo(sample: f32) -> (f32, f32) {
    (sample, sample)
}

#[cfg(windows)]
fn write_stereo_frame(
    output: &mut [u8],
    frame_index: usize,
    (left, right): (f32, f32),
    invalid_sample_error: &str,
) -> Result<(), String> {
    if !left.is_finite() || !right.is_finite() {
        return Err(invalid_sample_error.into());
    }
    let base = frame_index * 8;
    output[base..base + 4].copy_from_slice(&left.to_le_bytes());
    output[base + 4..base + 8].copy_from_slice(&right.to_le_bytes());
    Ok(())
}

#[cfg(test)]
mod channel_mapping_tests {
    #[cfg(windows)]
    use super::main_audio_bus;
    use super::{mono_to_stereo, stereo_to_mono};

    #[test]
    fn mono_effect_input_receives_stereo_average() {
        assert_eq!(stereo_to_mono(0.25, -0.5), -0.125);
    }

    #[test]
    fn mono_effect_or_instrument_output_is_centered_in_stereo() {
        assert_eq!(mono_to_stereo(0.375), (0.375, 0.375));
    }

    #[cfg(windows)]
    #[test]
    fn main_bus_uses_channel_layout_not_the_number_of_buses() {
        use vst3_host::audio::AudioBusConfig;

        let buses = [
            AudioBusConfig {
                channel_count: 2,
                active: true,
            },
            AudioBusConfig {
                channel_count: 1,
                active: false,
            },
        ];

        assert_eq!(main_audio_bus(&buses, "sortie"), Ok((0, 2)));
    }

    #[cfg(windows)]
    #[test]
    fn inactive_sidechain_bus_is_not_selected_as_main_audio() {
        use vst3_host::audio::AudioBusConfig;

        let buses = [
            AudioBusConfig {
                channel_count: 2,
                active: false,
            },
            AudioBusConfig {
                channel_count: 1,
                active: true,
            },
        ];

        assert_eq!(main_audio_bus(&buses, "entrée"), Ok((1, 1)));
    }
}
