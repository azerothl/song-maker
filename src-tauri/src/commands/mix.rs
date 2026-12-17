use super::separation::read_separation_info;
use super::{push_undo, AppState};
use crate::library::{load_project, project_folder, save_project};
use crate::mix::{
    downsample_wav_bit_depth, export_flac_with_bit_depth, export_mp3_with_bitrate,
    render_export_mix, write_export_json_with_warnings, write_interleaved_f32_wav,
};
use crate::models::*;
use crate::paths::{
    atomic_write_json, default_cache_dir, ensure_dir, file_mtime_iso, next_folder_id, now_iso,
};
use crate::pins::BIT_DEPTH;
use base64::Engine as _;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::Manager;

/// Validate optional pack (`folder` | `zip`). `None` = leave files in project exports only.
fn normalize_export_pack(pack: Option<&str>) -> Result<Option<String>, String> {
    match pack {
        None => Ok(None),
        Some(p) => {
            let p = p.trim().to_lowercase();
            if p != "folder" && p != "zip" {
                return Err("pack : folder ou zip.".into());
            }
            Ok(Some(p))
        }
    }
}

/// Copy or zip export artifacts to a concrete destination (no dialog). Used by pack delivery
/// and unit-tested for folder vs zip (#168).
pub(crate) fn write_export_pack_to_destination(
    pack: &str,
    destination: &Path,
    files: &[(PathBuf, String)],
) -> Result<(), String> {
    if pack == "folder" {
        ensure_dir(destination).map_err(|e| e.to_string())?;
        for (src, name) in files {
            let target = destination.join(name);
            let same_path = match (src.canonicalize(), target.canonicalize()) {
                (Ok(source), Ok(target)) => source == target,
                _ => src == &target,
            };
            if !same_path {
                std::fs::copy(src, target).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    } else if pack == "zip" {
        if let Some(parent) = destination.parent() {
            ensure_dir(parent).map_err(|e| e.to_string())?;
        }
        let file = std::fs::File::create(destination).map_err(|e| e.to_string())?;
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (src, name) in files {
            zip.start_file(name, options).map_err(|e| e.to_string())?;
            let bytes = std::fs::read(src).map_err(|e| e.to_string())?;
            zip.write_all(&bytes).map_err(|e| e.to_string())?;
        }
        zip.finish().map_err(|e| e.to_string())?;
        Ok(())
    } else {
        Err("pack : folder ou zip.".into())
    }
}

/// Honor `req.pack`: dialog (or explicit destination) then folder copy / zip.
/// Returns the user-facing path when delivery ran; `None` if cancelled or pack unset.
fn deliver_export_pack(
    app: &tauri::AppHandle,
    pack: &str,
    destination: Option<String>,
    files: &[(PathBuf, String)],
    default_zip_name: &str,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let dest = if let Some(d) = destination {
        PathBuf::from(d)
    } else if pack == "folder" {
        let Some(picked) = app.dialog().file().blocking_pick_folder() else {
            return Ok(None);
        };
        picked.into_path().map_err(|e| e.to_string())?
    } else {
        let Some(picked) = app
            .dialog()
            .file()
            .set_file_name(default_zip_name)
            .add_filter("Archive ZIP", &["zip"])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        picked.into_path().map_err(|e| e.to_string())?
    };

    write_export_pack_to_destination(pack, &dest, files)?;
    Ok(Some(dest.display().to_string()))
}

#[tauri::command]
pub fn load_mix(id: String) -> Result<Option<MixDoc>, String> {
    let folder = project_folder(&id);
    let doc = load_project(&folder)?;
    let Some(mix_id) = doc.active_mix_id else {
        return Ok(None);
    };
    let path = folder.join("mixes").join(format!("{mix_id}.json"));
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    Ok(Some(
        serde_json::from_str(&text).map_err(|e| e.to_string())?,
    ))
}

/// Create a persistent empty MIDI lane in the active arrangement (#420).
#[tauri::command]
pub fn add_empty_midi_track(
    state: tauri::State<'_, AppState>,
    id: String,
    voice_id: String,
    name: String,
) -> Result<MixDoc, String> {
    let voice_id = voice_id.trim();
    let name = name.trim();
    if voice_id.is_empty() || voice_id.len() > 128 {
        return Err("Identifiant de voix MIDI invalide.".into());
    }
    if name.is_empty() || name.len() > 120 {
        return Err("Nom de piste MIDI invalide.".into());
    }

    let folder = project_folder(&id);
    let project_lock = crate::project_transaction::lock_for(&folder);
    let _project_guard = project_lock.lock();
    let mut doc = load_project(&folder)?;
    let (mut mix, path) = if let Some(mix_id) = doc.active_mix_id.as_deref() {
        let path = folder.join("mixes").join(format!("{mix_id}.json"));
        let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        (
            serde_json::from_str::<MixDoc>(&text).map_err(|e| e.to_string())?,
            path,
        )
    } else {
        let mixes_dir = folder.join("mixes");
        ensure_dir(&mixes_dir).map_err(|e| e.to_string())?;
        let mix_id = next_folder_id(&mixes_dir, "mix-v")?;
        let mix = crate::mix::empty_mix(&mix_id);
        let path = mixes_dir.join(format!("{mix_id}.json"));
        doc.active_mix_id = Some(mix_id);
        (mix, path)
    };

    if mix.tracks.iter().any(|track| track.id == voice_id) {
        return Ok(mix);
    }
    push_undo(&state, &id, serde_json::to_value(&mix).unwrap());
    mix.tracks.push(MixTrack {
        id: voice_id.to_string(),
        role: "midi".into(),
        name: name.into(),
        gain_db: 0.0,
        pan: 0.0,
        mute: false,
        solo: false,
        locked: false,
        ai_separated: false,
        clips: Vec::new(),
        bandit: None,
        vst3_effects: Vec::new(),
        experimental_vst3_insert: None,
    });
    atomic_write_json(&path, &mix)?;
    doc.updated_at = now_iso();
    save_project(&folder, &doc)?;
    Ok(mix)
}

/// Remove an assistant-created MIDI lane while it is still an empty mix track.
#[tauri::command]
pub fn remove_empty_midi_track(
    state: tauri::State<'_, AppState>,
    id: String,
    voice_id: String,
) -> Result<MixDoc, String> {
    let folder = project_folder(&id);
    let project_lock = crate::project_transaction::lock_for(&folder);
    let _project_guard = project_lock.lock();
    let mut doc = load_project(&folder)?;
    let mix_id = doc
        .active_mix_id
        .clone()
        .ok_or_else(|| "Aucun mix actif.".to_string())?;
    let path = folder.join("mixes").join(format!("{mix_id}.json"));
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut mix: MixDoc = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let Some(index) = mix.tracks.iter().position(|track| track.id == voice_id) else {
        return Ok(mix);
    };
    let track = &mix.tracks[index];
    if track.role != "midi" || !track.clips.is_empty() {
        return Err("Seule une piste MIDI sans clip peut être retirée par l’assistant.".into());
    }
    push_undo(&state, &id, serde_json::to_value(&mix).unwrap());
    mix.tracks.remove(index);
    atomic_write_json(&path, &mix)?;
    doc.updated_at = now_iso();
    save_project(&folder, &doc)?;
    Ok(mix)
}

#[tauri::command]
pub fn update_mix(
    state: tauri::State<'_, AppState>,
    id: String,
    update: MixUpdate,
) -> Result<MixDoc, String> {
    let folder = project_folder(&id);
    let project_lock = crate::project_transaction::lock_for(&folder);
    let _project_guard = project_lock.lock();
    let doc = load_project(&folder)?;
    let mix_id = doc
        .active_mix_id
        .ok_or_else(|| "Aucun mix actif.".to_string())?;
    let path = folder.join("mixes").join(format!("{mix_id}.json"));
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut mix: MixDoc = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut updated_tracks = mix.clone();
    apply_track_updates(&mut updated_tracks, update.tracks, update.track_order)?;
    push_undo(&state, &id, serde_json::to_value(&mix).unwrap());
    mix = updated_tracks;
    mix.master_gain_db = update.master_gain_db;
    if let Some(tempo_map) = update.tempo_map {
        for ev in &tempo_map {
            if ev.start_ms < 0 || ev.quarter_bpm == 0 || ev.quarter_bpm > 400 {
                return Err("Tempo map invalide (startMs ≥ 0, BPM 1..400).".into());
            }
        }
        mix.tempo_map = tempo_map;
    }
    if let Some(time_signatures) = update.time_signatures {
        for ev in &time_signatures {
            if ev.start_ms < 0 || ev.numerator == 0 || ev.denominator == 0 {
                return Err("Métrique invalide.".into());
            }
        }
        mix.time_signatures = time_signatures;
    }
    if let Some(markers) = update.markers {
        for mk in &markers {
            if mk.start_ms < 0 || mk.id.trim().is_empty() {
                return Err("Marqueur invalide.".into());
            }
        }
        mix.markers = markers;
    }
    if update.clear_vst3_master_insert {
        mix.vst3_master_insert = None;
    }
    if let Some(config) = update.vst3_master_insert {
        if config.plugin_path.trim().is_empty() || config.plugin_name.trim().is_empty() {
            return Err("Plugin VST3 invalide.".into());
        }
        crate::vst3_host::validate_plugin_parameters(&config.parameters)
            .map_err(|_| "Réglages VST3 invalides.".to_string())?;
        if let Some(state_b64) = config.state_b64.as_deref() {
            let state = base64::engine::general_purpose::STANDARD
                .decode(state_b64)
                .map_err(|e| format!("État du plugin VST3 invalide : {e}"))?;
            if state.len() > 24 * 1024 * 1024 {
                return Err("L’état du plugin VST3 dépasse la taille maximale autorisée.".into());
            }
        }
        mix.vst3_master_insert = Some(config);
    }
    atomic_write_json(&path, &mix)?;
    // La lecture live est Web Audio (stems / prise). Le rendu 24 bits reste pour l’export.
    Ok(mix)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceClipPassage {
    mix_id: String,
    track_id: String,
    clip_id: String,
    source_sha256: String,
    generation_id: String,
    start_ms: i64,
    duration_ms: i64,
    alternate_start_ms: i64,
}

#[tauri::command]
pub async fn replace_clip_passage(
    app: tauri::AppHandle,
    id: String,
    request: ReplaceClipPassage,
) -> Result<MixDoc, String> {
    tokio::task::spawn_blocking(move || {
        let folder = project_folder(&id);
        let lock = crate::project_transaction::lock_for(&folder);
        let _guard = lock.lock();
        let project = load_project(&folder)?;
        if project.active_mix_id.as_deref() != Some(request.mix_id.as_str()) {
            return Err("PASSAGE_CLIP_CHANGED".into());
        }
        let mix_path = folder
            .join("mixes")
            .join(format!("{}.json", request.mix_id));
        let mut mix: MixDoc = serde_json::from_reader(
            std::fs::File::open(&mix_path).map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())?;
        let previous = serde_json::to_value(&mix).map_err(|error| error.to_string())?;
        let track = mix
            .tracks
            .iter_mut()
            .find(|track| track.id == request.track_id)
            .ok_or("PASSAGE_CLIP_CHANGED")?;
        if track.locked
            || track.ai_separated
            || track.role.eq_ignore_ascii_case("midi")
            || track.clips.len() != 1
        {
            return Err("PASSAGE_INCOMPATIBLE_CLIP".into());
        }
        let clip = &mut track.clips[0];
        if clip.id != request.clip_id || clip.source_sha256 != request.source_sha256 {
            return Err("PASSAGE_CLIP_CHANGED".into());
        }
        if !clip.take_active
            || clip.take_group_id.is_some()
            || (clip.processing_enabled
                && (clip.follow_project_tempo
                    || (clip.time_stretch_ratio - 1.0).abs() > 0.0001
                    || clip.pitch_semitones.abs() > 0.0001))
        {
            return Err("PASSAGE_INCOMPATIBLE_CLIP".into());
        }
        if request.start_ms < 0
            || request.alternate_start_ms < 0
            || request.duration_ms < 50
            || request.start_ms.saturating_add(request.duration_ms) > clip.duration_ms
        {
            return Err("PASSAGE_OUT_OF_BOUNDS".into());
        }
        let position = clip
            .offset_ms
            .checked_add(request.start_ms)
            .filter(|position| *position >= 0)
            .ok_or("PASSAGE_OUT_OF_BOUNDS")?;
        let original = crate::mix::resolve_clip_path(&folder, clip);
        let alternate = super::shared::published_generation_wav(&folder, &request.generation_id)?;
        let root = folder.canonicalize().map_err(|error| error.to_string())?;
        let original = original.canonicalize().map_err(|error| error.to_string())?;
        let alternate = alternate
            .canonicalize()
            .map_err(|error| error.to_string())?;
        if !original.starts_with(&root) || !alternate.starts_with(&root) || original == alternate {
            return Err("PASSAGE_INCOMPATIBLE_CLIP".into());
        }
        let relative_path = format!("user-audio/passage-{}.wav", uuid::Uuid::new_v4());
        let output = folder.join(&relative_path);
        ensure_dir(&folder.join("user-audio")).map_err(|error| error.to_string())?;
        let hash = (|| {
            crate::mix::splice_wave_section(
                &original,
                &alternate,
                position,
                request.alternate_start_ms,
                request.duration_ms,
                &output,
            )?;
            crate::hashutil::sha256_file(&output)
        })();
        clip.source_sha256 = match hash {
            Ok(value) => value,
            Err(error) => {
                let _ = std::fs::remove_file(&output);
                return Err(error);
            }
        };
        clip.source_path = relative_path;
        if let Err(error) = atomic_write_json(&mix_path, &mix) {
            let _ = std::fs::remove_file(&output);
            return Err(error);
        }
        push_undo(&app.state::<AppState>(), &id, previous);
        Ok(mix)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn apply_track_updates(
    mix: &mut MixDoc,
    updates: Vec<MixTrackUpdate>,
    track_order: Option<Vec<String>>,
) -> Result<(), String> {
    let mut candidate = mix.clone();
    apply_track_updates_inner(&mut candidate, updates, track_order)?;
    *mix = candidate;
    Ok(())
}

fn apply_track_updates_inner(
    mix: &mut MixDoc,
    updates: Vec<MixTrackUpdate>,
    track_order: Option<Vec<String>>,
) -> Result<(), String> {
    let ordered_ids = validate_track_order(&mix.tracks, track_order.as_deref())?;

    for update in &updates {
        if let Some(name) = update.name.as_deref() {
            let trimmed = name.trim();
            if trimmed.is_empty() || trimmed.chars().count() > 80 {
                return Err("Le nom d’une piste doit contenir entre 1 et 80 caractères.".into());
            }
            if !mix.tracks.iter().any(|track| track.id == update.id) {
                return Err(format!("Piste inconnue : {}.", update.id));
            }
        }
    }

    for update in updates {
        if let Some(track) = mix.tracks.iter_mut().find(|track| track.id == update.id) {
            if let Some(name) = update.name {
                track.name = name.trim().to_string();
            }
            track.gain_db = update.gain_db;
            track.pan = update.pan.clamp(-1.0, 1.0);
            track.mute = update.mute;
            track.solo = update.solo;
            if let Some(clips) = update.clips {
                for clip in &clips {
                    if clip.duration_ms < 0
                        || clip.start_ms < 0
                        || clip.offset_ms < 0
                        || clip.fade_in_ms < 0
                        || clip.fade_out_ms < 0
                    {
                        return Err("Paramètres de clip invalides (valeurs négatives).".into());
                    }
                    if clip.fade_in_ms + clip.fade_out_ms > clip.duration_ms {
                        return Err(format!("Fondus trop longs pour le clip {}.", clip.id));
                    }
                    if clip.time_stretch_ratio <= 0.0
                        || !(0.25..=4.0).contains(&clip.time_stretch_ratio)
                    {
                        return Err(format!(
                            "Ratio d’étirement invalide pour le clip {} (0,25…4).",
                            clip.id
                        ));
                    }
                    if !(-12.0..=12.0).contains(&clip.pitch_semitones) {
                        return Err(format!(
                            "Transposition hors plage pour le clip {} (−12…+12).",
                            clip.id
                        ));
                    }
                }
                track.clips = clips;
            }
            if let Some(effects) = update.vst3_effects {
                validate_track_vst3_effects(&effects)?;
                track.vst3_effects = effects;
            }
        }
    }

    if let Some(ordered_ids) = ordered_ids {
        let order_index: std::collections::HashMap<_, _> = ordered_ids
            .into_iter()
            .enumerate()
            .map(|(index, id)| (id, index))
            .collect();
        mix.tracks
            .sort_by_key(|track| order_index.get(&track.id).copied().unwrap_or(usize::MAX));
    }
    Ok(())
}

fn validate_track_vst3_effects(effects: &[crate::models::Vst3TrackEffect]) -> Result<(), String> {
    if effects.len() > 16 {
        return Err("Une piste ne peut contenir que 16 effets VST3 au maximum.".into());
    }
    let mut ids = std::collections::HashSet::new();
    for effect in effects {
        if effect.id.trim().is_empty()
            || effect.id.chars().count() > 128
            || !ids.insert(effect.id.as_str())
            || effect.plugin_path.trim().is_empty()
            || effect.plugin_path.chars().count() > 2048
            || effect.plugin_name.trim().is_empty()
            || effect.plugin_name.chars().count() > 256
        {
            return Err("Chaîne d’effets VST3 invalide.".into());
        }
        crate::vst3_host::validate_plugin_parameters(&effect.parameters)
            .map_err(|_| "Réglages d’un effet VST3 invalides.".to_string())?;
        if let Some(state_b64) = effect.state_b64.as_deref() {
            use base64::Engine as _;
            let state = base64::engine::general_purpose::STANDARD
                .decode(state_b64)
                .map_err(|error| format!("État d’un effet VST3 invalide : {error}"))?;
            if state.len() > 24 * 1024 * 1024 {
                return Err("L’état d’un effet VST3 dépasse la taille maximale autorisée.".into());
            }
        }
    }
    Ok(())
}

fn validate_track_order(
    tracks: &[MixTrack],
    track_order: Option<&[String]>,
) -> Result<Option<Vec<String>>, String> {
    let Some(track_order) = track_order else {
        return Ok(None);
    };
    let existing_ids: std::collections::HashSet<_> =
        tracks.iter().map(|track| track.id.as_str()).collect();
    let requested_ids: std::collections::HashSet<_> =
        track_order.iter().map(String::as_str).collect();
    if existing_ids.len() != tracks.len()
        || requested_ids.len() != track_order.len()
        || requested_ids != existing_ids
    {
        return Err(
            "L’ordre des pistes doit contenir une seule fois chaque piste du projet.".into(),
        );
    }
    Ok(Some(track_order.to_vec()))
}

#[tauri::command]
pub fn save_mix_version(id: String) -> Result<MixDoc, String> {
    let folder = project_folder(&id);
    let project_lock = crate::project_transaction::lock_for(&folder);
    let _project_guard = project_lock.lock();
    let mut doc = load_project(&folder)?;
    let current_id = doc
        .active_mix_id
        .clone()
        .ok_or_else(|| "Aucun mix actif.".to_string())?;
    let current_path = folder.join("mixes").join(format!("{current_id}.json"));
    let text = std::fs::read_to_string(&current_path).map_err(|e| e.to_string())?;
    let mut mix: MixDoc = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let new_id = next_folder_id(&folder.join("mixes"), "mix-v")?;
    mix.id = new_id.clone();
    atomic_write_json(&folder.join("mixes").join(format!("{new_id}.json")), &mix)?;
    doc.active_mix_id = Some(new_id);
    doc.updated_at = now_iso();
    save_project(&folder, &doc)?;
    Ok(mix)
}

/// List mix snapshots for the Versions timeline (#133). Skips the first mix of
/// each separation (covered by the « Pistes séparées » event) so only later
/// saves appear as « Mix modifié ».
#[tauri::command]
pub fn list_mix_versions(id: String) -> Result<Vec<MixVersionSummary>, String> {
    let folder = project_folder(&id);
    let doc = load_project(&folder)?;
    let mixes_dir = folder.join("mixes");
    if !mixes_dir.is_dir() {
        return Ok(vec![]);
    }
    let active = doc.active_mix_id.as_deref();
    let mut by_sep: std::collections::BTreeMap<String, Vec<(String, String)>> =
        std::collections::BTreeMap::new();
    for entry in std::fs::read_dir(&mixes_dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let value: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        let mix_id = value
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if mix_id.is_empty() {
            continue;
        }
        let sep_id = value
            .get("separationId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let created = value
            .get("updatedAt")
            .or_else(|| value.get("createdAt"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| file_mtime_iso(&path))
            .unwrap_or_else(now_iso);
        by_sep.entry(sep_id).or_default().push((mix_id, created));
    }
    let mut out = Vec::new();
    for (sep_id, mut rows) in by_sep {
        rows.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        for (mix_id, created) in rows.into_iter().skip(1) {
            out.push(MixVersionSummary {
                id: mix_id.clone(),
                separation_id: sep_id.clone(),
                created_at: created,
                is_active: active == Some(mix_id.as_str()),
            });
        }
    }
    out.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(out)
}

#[tauri::command]
pub fn render_preview(id: String) -> Result<String, String> {
    let folder = project_folder(&id);
    let doc = load_project(&folder)?;
    // Prévisualisation = fichier source jouable (prise), pas le mix PCM 24 bits
    // (mal décodé par le WebView). Avec un mix actif, on renvoie quand même la
    // prise pour le repli ; la lecture principale utilise `playback_sources`.
    let source = if let Some(gen_id) = &doc.active_generation_id {
        folder.join("generations").join(gen_id).join("audio.wav")
    } else {
        return Err("Aucun audio à lire.".into());
    };

    if !source.is_file() {
        return Err(format!("Fichier audio manquant : {}", source.display()));
    }

    let playback_dir = default_cache_dir().join("preview");
    ensure_dir(&playback_dir).map_err(|e| e.to_string())?;
    let playback = playback_dir.join("playback.wav");
    let need_copy = match (source.metadata(), playback.metadata()) {
        (Ok(src_meta), Ok(dst_meta)) => {
            src_meta.len() != dst_meta.len()
                || src_meta
                    .modified()
                    .ok()
                    .zip(dst_meta.modified().ok())
                    .map(|(s, d)| s > d)
                    .unwrap_or(true)
        }
        _ => true,
    };
    if need_copy {
        std::fs::copy(&source, &playback).map_err(|e| format!("Préparation lecture audio: {e}"))?;
    }
    Ok(playback.display().to_string())
}

fn isolation_original(
    folder: &Path,
    mix: &MixDoc,
    track: &MixTrack,
    path: &Path,
) -> Option<String> {
    use super::clip_separation::{clip_stem_dir, valid_id};
    let directory = if track.ai_separated && valid_id(&mix.separation_id) {
        folder.join("separations").join(&mix.separation_id)
    } else {
        let group = track
            .id
            .strip_prefix("trk-clip-")?
            .strip_suffix(&format!("-{}", track.role))?
            .parse::<uuid::Uuid>()
            .ok()?;
        folder.join(clip_stem_dir(group))
    };
    let original = directory.join(if track.ai_separated {
        "input-44100.wav"
    } else {
        "original.wav"
    });
    if !original.is_file() {
        return None;
    }
    let project_root = folder.canonicalize().ok()?;
    let directory = directory.canonicalize().ok()?;
    if !directory.starts_with(project_root)
        || path.canonicalize().ok()?.parent()? != directory
        || original.canonicalize().ok()?.parent()? != directory
    {
        return None;
    }
    Some(original.display().to_string())
}

fn playback_stem(
    folder: &Path,
    mix: &MixDoc,
    track: &MixTrack,
) -> Result<Option<PlaybackStem>, String> {
    let mut source_paths = std::collections::BTreeMap::new();
    for clip in &track.clips {
        if clip.source_path.is_empty() || source_paths.contains_key(&clip.source_path) {
            continue;
        }
        let abs = folder.join(&clip.source_path);
        source_paths.insert(clip.source_path.clone(), abs.display().to_string());
    }
    let Some(active) = track
        .clips
        .iter()
        .find(|c| c.take_active && !c.source_path.is_empty())
    else {
        return Ok(None);
    };
    let abs = Path::new(&source_paths[&active.source_path]);
    if !abs.is_file() {
        // Skip moved user originals, but never substitute an inactive recording.
        if track.ai_separated || source_paths.len() > 1 {
            return Err(format!("Stem manquant : {}", abs.display()));
        }
        return Ok(None);
    }
    Ok(Some(PlaybackStem {
        role: track.role.clone(),
        name: track.name.clone(),
        track_id: track.id.clone(),
        path: abs.display().to_string(),
        isolation_original: isolation_original(folder, mix, track, abs),
        source_paths: if source_paths.len() > 1 {
            source_paths
        } else {
            Default::default()
        },
    }))
}

/// Chemins absolus de la prise active et des stems / pistes utilisateur float32 pour Web Audio.
#[tauri::command]
pub fn playback_sources(id: String) -> Result<PlaybackSources, String> {
    let folder = project_folder(&id);
    let doc = load_project(&folder)?;
    let gen_id = doc.active_generation_id.clone();
    let gen_wav = gen_id
        .as_ref()
        .map(|gid| folder.join("generations").join(gid).join("audio.wav"));
    let gen_wav_ok = gen_wav.as_ref().is_some_and(|p| p.is_file());

    if let Some(mix_id) = &doc.active_mix_id {
        let path = folder.join("mixes").join(format!("{mix_id}.json"));
        let mix: MixDoc =
            serde_json::from_str(&std::fs::read_to_string(&path).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        let mut stems = Vec::new();
        for track in &mix.tracks {
            if let Some(stem) = playback_stem(&folder, &mix, track)? {
                stems.push(stem);
            }
        }
        if !stems.is_empty() {
            let label = match (&gen_id, gen_wav_ok) {
                (Some(gid), true) => format!("{gid} · mix"),
                _ => "Mix (pistes)".into(),
            };
            return Ok(PlaybackSources {
                mode: "stems".into(),
                generation_id: gen_id.clone(),
                generation_wav: if gen_wav_ok {
                    gen_wav.map(|p| p.display().to_string())
                } else {
                    None
                },
                stems,
                bandit_originals: super::bandit::originals(&folder, &mix),
                label,
            });
        }
        if !gen_wav_ok {
            return Err("Mix actif sans pistes audio lisibles.".into());
        }
    }

    let Some(gid) = gen_id else {
        return Err("Aucun audio à lire.".into());
    };
    let gen_path = folder.join("generations").join(&gid).join("audio.wav");
    if !gen_path.is_file() {
        return Err(format!("Fichier audio manquant : {}", gen_path.display()));
    }
    Ok(PlaybackSources {
        mode: "generation".into(),
        generation_id: Some(gid.clone()),
        generation_wav: Some(gen_path.display().to_string()),
        stems: vec![],
        bandit_originals: Default::default(),
        label: gid,
    })
}

/// Lit les octets du WAV de prévisualisation (repli si le protocole asset échoue).
#[tauri::command]
pub fn read_preview_audio(id: String) -> Result<Vec<u8>, String> {
    let path = render_preview(id)?;
    std::fs::read(&path).map_err(|e| format!("Lecture audio {path}: {e}"))
}

#[tauri::command]
pub fn export_audio(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
    id: String,
    req: ExportRequest,
) -> Result<String, String> {
    super::with_profile_export_busy(&state, || export_audio_inner(app, id, req))
}

fn export_audio_inner(
    app: tauri::AppHandle,
    id: String,
    req: ExportRequest,
) -> Result<String, String> {
    let folder = project_folder(&id);
    let doc = load_project(&folder)?;
    let exports = folder.join("exports");
    ensure_dir(&exports).map_err(|e| e.to_string())?;
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%SZ");
    let format = req.format.to_lowercase();
    if format != "wav" && format != "flac" && format != "mp3" {
        return Err("Format : wav, flac ou mp3 (livraison).".into());
    }
    let pack = normalize_export_pack(req.pack.as_deref())?;

    let bit_depth = req.bit_depth.unwrap_or(BIT_DEPTH);
    let bitrate = req.bitrate_kbps.unwrap_or(320);

    let wav_primary = exports.join(format!("export-{stamp}-master.wav"));
    let peak_trim = if let Some(mix_id) = &doc.active_mix_id {
        let path = folder.join("mixes").join(format!("{mix_id}.json"));
        let mix: MixDoc =
            serde_json::from_str(&std::fs::read_to_string(&path).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        render_export_mix(
            &mix,
            &folder,
            doc.active_generation_id.as_deref(),
            &wav_primary,
        )?
    } else if let Some(gen_id) = &doc.active_generation_id {
        let src = folder.join("generations").join(gen_id).join("audio.wav");
        std::fs::copy(&src, &wav_primary).map_err(|e| e.to_string())?;
        0.0
    } else {
        return Err("Rien à exporter.".into());
    };

    let final_path = if format == "flac" {
        let flac = exports.join(format!("export-{stamp}.flac"));
        export_flac_with_bit_depth(&wav_primary, &flac, bit_depth)?;
        let _ = std::fs::remove_file(&wav_primary);
        flac
    } else if format == "mp3" {
        let mp3 = exports.join(format!("export-{stamp}.mp3"));
        export_mp3_with_bitrate(&wav_primary, &mp3, bitrate)?;
        let _ = std::fs::remove_file(&wav_primary);
        mp3
    } else if bit_depth == 16 {
        let wav16 = exports.join(format!("export-{stamp}.wav"));
        downsample_wav_bit_depth(&wav_primary, &wav16, 16)?;
        if wav_primary != wav16 {
            let _ = std::fs::remove_file(&wav_primary);
        }
        wav16
    } else {
        let wav_out = exports.join(format!("export-{stamp}.wav"));
        if wav_primary != wav_out && std::fs::rename(&wav_primary, &wav_out).is_err() {
            std::fs::copy(&wav_primary, &wav_out).map_err(|e| e.to_string())?;
            let _ = std::fs::remove_file(&wav_primary);
        }
        wav_out
    };

    let warnings = read_separation_info(&folder, &doc)
        .map(|info| info.warnings)
        .unwrap_or_default();
    let json_path = exports.join(format!("export-{stamp}.json"));
    write_export_json_with_warnings(
        &json_path,
        &format,
        &final_path,
        peak_trim,
        bit_depth,
        Some("rust-10.5"),
        Some("approximate"),
        &warnings,
    )?;

    let audio_name = final_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("export")
        .to_string();
    let json_name = json_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("export.json")
        .to_string();
    let files = vec![(final_path.clone(), audio_name), (json_path, json_name)];

    if let Some(pack) = pack.as_deref() {
        let zip_name = format!("export-{id}-{stamp}.zip");
        if let Some(delivered) =
            deliver_export_pack(&app, pack, req.destination, &files, &zip_name)?
        {
            return Ok(delivered);
        }
    } else if let Some(dest) = req.destination {
        std::fs::copy(&final_path, &dest).map_err(|e| e.to_string())?;
        return Ok(dest);
    }
    Ok(final_path.display().to_string())
}

/// Export a float32 mix baked by `@song-maker/mix-production` (same bake as Web Audio).
#[tauri::command]
pub fn export_pcm_audio(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    use tauri::ipc::InvokeBody;
    #[derive(serde::Deserialize)]
    struct PcmExport {
        id: String,
        req: ExportPcmRequest,
    }

    let payload: PcmExport = match request.body() {
        InvokeBody::Json(value) => {
            serde_json::from_value(value.clone()).map_err(|error| error.to_string())?
        }
        InvokeBody::Raw(bytes) => {
            // Four little-endian bytes give the metadata length, followed by JSON and raw PCM.
            let Some(length) = bytes
                .get(..4)
                .and_then(|prefix| <[u8; 4]>::try_from(prefix).ok())
            else {
                return Err("En-tête d’export PCM incomplet.".into());
            };
            let header_len = u32::from_le_bytes(length) as usize;
            if header_len > 16_384 || header_len >= bytes.len() - 4 {
                return Err("En-tête d’export PCM invalide.".into());
            }
            let (header, pcm) = bytes[4..].split_at(header_len);
            let mut export: PcmExport =
                serde_json::from_slice(header).map_err(|error| error.to_string())?;
            export.req.pcm_le = pcm.to_vec();
            export
        }
    };
    super::with_profile_export_busy(&state, || {
        export_pcm_audio_inner(app, payload.id, payload.req)
    })
}

fn export_pcm_audio_inner(
    app: tauri::AppHandle,
    id: String,
    req: ExportPcmRequest,
) -> Result<String, String> {
    let folder = project_folder(&id);
    let doc = load_project(&folder)?;
    let exports = folder.join("exports");
    ensure_dir(&exports).map_err(|e| e.to_string())?;
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%SZ");
    let format = req.format.to_lowercase();
    if format != "wav" && format != "flac" && format != "mp3" {
        return Err("Format : wav, flac ou mp3 (livraison).".into());
    }
    if req.channels != 2 {
        return Err("Export PCM : stéréo (2 canaux) requis.".into());
    }
    let pack = normalize_export_pack(req.pack.as_deref())?;

    let safe_stem = req
        .file_stem
        .as_deref()
        .map(|s| {
            let cleaned: String = s
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            if cleaned.is_empty() {
                format!("export-{stamp}")
            } else {
                format!("{cleaned}-{stamp}")
            }
        })
        .unwrap_or_else(|| format!("export-{stamp}"));

    let wav_out = exports.join(format!("{safe_stem}-master.wav"));
    write_interleaved_f32_wav(&req.pcm_le, req.sample_rate, req.channels, &wav_out)?;
    let bit_depth = req.bit_depth.unwrap_or(BIT_DEPTH);
    let bitrate = req.bitrate_kbps.unwrap_or(320);

    let final_path = if format == "flac" {
        let flac = exports.join(format!("{safe_stem}.flac"));
        export_flac_with_bit_depth(&wav_out, &flac, bit_depth)?;
        let _ = std::fs::remove_file(&wav_out);
        flac
    } else if format == "mp3" {
        let mp3 = exports.join(format!("{safe_stem}.mp3"));
        export_mp3_with_bitrate(&wav_out, &mp3, bitrate)?;
        let _ = std::fs::remove_file(&wav_out);
        mp3
    } else if bit_depth == 16 {
        let wav16 = exports.join(format!("{safe_stem}.wav"));
        downsample_wav_bit_depth(&wav_out, &wav16, 16)?;
        if wav_out != wav16 {
            let _ = std::fs::remove_file(&wav_out);
        }
        wav16
    } else {
        let renamed = exports.join(format!("{safe_stem}.wav"));
        if wav_out != renamed && std::fs::rename(&wav_out, &renamed).is_err() {
            std::fs::copy(&wav_out, &renamed).map_err(|e| e.to_string())?;
            let _ = std::fs::remove_file(&wav_out);
        }
        renamed
    };

    let render_path = if req.render_path.is_empty() {
        "mix-production-ts"
    } else {
        &req.render_path
    };
    let match_mode = if req.match_mode.is_empty() {
        "approximate"
    } else {
        &req.match_mode
    };
    let warnings = read_separation_info(&folder, &doc)
        .map(|info| info.warnings)
        .unwrap_or_default();
    let json_path = exports.join(format!("{safe_stem}.json"));
    write_export_json_with_warnings(
        &json_path,
        &format,
        &final_path,
        req.peak_trim_db,
        bit_depth,
        Some(render_path),
        Some(match_mode),
        &warnings,
    )?;

    let audio_name = final_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("export")
        .to_string();
    let json_name = json_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("export.json")
        .to_string();
    let files = vec![(final_path.clone(), audio_name), (json_path, json_name)];

    if let Some(pack) = pack.as_deref() {
        let zip_name = format!("{safe_stem}.zip");
        if let Some(delivered) =
            deliver_export_pack(&app, pack, req.destination, &files, &zip_name)?
        {
            return Ok(delivered);
        }
    } else if let Some(dest) = req.destination {
        std::fs::copy(&final_path, &dest).map_err(|e| e.to_string())?;
        return Ok(dest);
    }
    Ok(final_path.display().to_string())
}

#[tauri::command]
pub fn undo_mix(state: tauri::State<'_, AppState>, id: String) -> Result<Option<MixDoc>, String> {
    let folder = project_folder(&id);
    let project_lock = crate::project_transaction::lock_for(&folder);
    let _project_guard = project_lock.lock();
    let mut g = state.undo.lock().unwrap();
    let entry = g.stacks.entry(id.clone()).or_default();
    let Some(prev) = entry.0.pop() else {
        return Ok(None);
    };
    let doc = load_project(&folder)?;
    let mix_id = doc
        .active_mix_id
        .ok_or_else(|| "Aucun mix actif.".to_string())?;
    let path = folder.join("mixes").join(format!("{mix_id}.json"));
    let current: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    entry.1.push(current);
    atomic_write_json(&path, &prev)?;
    let mix: MixDoc = serde_json::from_value(prev).map_err(|e| e.to_string())?;
    Ok(Some(mix))
}

#[tauri::command]
pub fn redo_mix(state: tauri::State<'_, AppState>, id: String) -> Result<Option<MixDoc>, String> {
    let folder = project_folder(&id);
    let project_lock = crate::project_transaction::lock_for(&folder);
    let _project_guard = project_lock.lock();
    let mut g = state.undo.lock().unwrap();
    let entry = g.stacks.entry(id.clone()).or_default();
    let Some(next) = entry.1.pop() else {
        return Ok(None);
    };
    let doc = load_project(&folder)?;
    let mix_id = doc
        .active_mix_id
        .ok_or_else(|| "Aucun mix actif.".to_string())?;
    let path = folder.join("mixes").join(format!("{mix_id}.json"));
    let current: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    entry.0.push(current);
    atomic_write_json(&path, &next)?;
    let mix: MixDoc = serde_json::from_value(next).map_err(|e| e.to_string())?;
    Ok(Some(mix))
}

#[cfg(test)]
mod track_update_tests {
    use super::apply_track_updates;
    use crate::mix::empty_mix;
    use crate::models::{MixTrack, MixTrackUpdate, Vst3TrackEffect};
    use crate::paths::atomic_write_json;

    fn track(id: &str, name: &str) -> MixTrack {
        MixTrack {
            id: id.into(),
            role: "user".into(),
            name: name.into(),
            gain_db: 0.0,
            pan: 0.0,
            mute: false,
            solo: false,
            locked: false,
            ai_separated: false,
            clips: Vec::new(),
            bandit: None,
            vst3_effects: Vec::new(),
            experimental_vst3_insert: None,
        }
    }

    fn update(id: &str, name: &str, gain_db: f32) -> MixTrackUpdate {
        MixTrackUpdate {
            id: id.into(),
            name: Some(name.into()),
            gain_db,
            pan: 0.0,
            mute: false,
            solo: false,
            clips: None,
            vst3_effects: None,
        }
    }

    #[test]
    fn names_and_display_order_survive_a_mix_save_reload_roundtrip() {
        let mut mix = empty_mix("mix-1");
        mix.tracks = vec![track("a", "Audio 1"), track("b", "Audio 2")];

        // AmpliTube 5 exposes 2,097 parameters, above the old mix limit of 512.
        let parameters = (0..2097).map(|id| (id, 0.625)).collect();
        let mut main = update("a", "Voix principale", -3.0);
        main.vst3_effects = Some(vec![Vst3TrackEffect {
            id: "fx-1".into(),
            plugin_path: "C:/VST3/Reverb.vst3".into(),
            plugin_name: "Reverb".into(),
            enabled: true,
            parameters,
            state_b64: Some("c3RhdGU=".into()),
        }]);
        apply_track_updates(
            &mut mix,
            vec![main, update("b", "Basse", -6.0)],
            Some(vec!["b".into(), "a".into()]),
        )
        .unwrap();

        let folder = std::env::temp_dir().join(format!("mix-track-order-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("mix.json");
        atomic_write_json(&path, &mix).unwrap();
        let reloaded: crate::models::MixDoc =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            reloaded
                .tracks
                .iter()
                .map(|track| (track.id.as_str(), track.name.as_str(), track.gain_db))
                .collect::<Vec<_>>(),
            vec![("b", "Basse", -6.0), ("a", "Voix principale", -3.0)]
        );
        let effect = &reloaded.tracks[1].vst3_effects[0];
        assert_eq!(effect.id, "fx-1");
        assert_eq!(effect.parameters.len(), 2097);
        assert_eq!(effect.parameters.get(&2096), Some(&0.625));
        assert_eq!(effect.state_b64.as_deref(), Some("c3RhdGU="));
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn invalid_effect_chain_does_not_change_any_mix_data() {
        let mut mix = empty_mix("mix-1");
        mix.tracks = vec![track("a", "Audio 1")];
        let before = serde_json::to_value(&mix).unwrap();
        let mut invalid = update("a", "Renommée", -3.0);
        invalid.vst3_effects = Some(vec![Vst3TrackEffect {
            id: "fx-invalid".into(),
            plugin_path: "C:/VST3/Reverb.vst3".into(),
            plugin_name: "Reverb".into(),
            enabled: true,
            parameters: std::collections::BTreeMap::from([(1, 1.5)]),
            state_b64: None,
        }]);

        assert!(apply_track_updates(&mut mix, vec![invalid], None).is_err());
        assert_eq!(serde_json::to_value(&mix).unwrap(), before);
    }

    #[test]
    fn invalid_order_is_rejected_without_changing_tracks() {
        let mut mix = empty_mix("mix-1");
        mix.tracks = vec![track("a", "Audio 1"), track("b", "Audio 2")];
        let before = serde_json::to_value(&mix).unwrap();

        let error = apply_track_updates(
            &mut mix,
            vec![update("a", "Renommée", 0.0)],
            Some(vec!["a".into(), "a".into()]),
        )
        .unwrap_err();

        assert!(error.contains("chaque piste"));
        assert_eq!(serde_json::to_value(&mix).unwrap(), before);
    }
}

#[cfg(test)]
mod export_pack_tests {
    use super::{normalize_export_pack, write_export_pack_to_destination};
    use std::io::Read;

    #[test]
    fn normalize_pack_accepts_folder_zip_or_none() {
        assert_eq!(normalize_export_pack(None).unwrap(), None);
        assert_eq!(
            normalize_export_pack(Some("Folder")).unwrap().as_deref(),
            Some("folder")
        );
        assert_eq!(
            normalize_export_pack(Some("ZIP")).unwrap().as_deref(),
            Some("zip")
        );
        assert!(normalize_export_pack(Some("tar")).is_err());
    }

    #[test]
    fn pack_folder_and_zip_write_audio_and_json() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("song-maker-pack-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("master.wav");
        let json = dir.join("master.json");
        std::fs::write(&audio, b"RIFF-fake").unwrap();
        std::fs::write(&json, br#"{"bitDepth":16}"#).unwrap();
        let files = vec![
            (audio.clone(), "master.wav".into()),
            (json.clone(), "master.json".into()),
        ];

        let folder_out = dir.join("out-folder");
        write_export_pack_to_destination("folder", &folder_out, &files).unwrap();
        assert_eq!(
            std::fs::read(folder_out.join("master.wav")).unwrap(),
            b"RIFF-fake"
        );
        assert!(folder_out.join("master.json").is_file());

        let zip_out = dir.join("out.zip");
        write_export_pack_to_destination("zip", &zip_out, &files).unwrap();
        let file = std::fs::File::open(&zip_out).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        assert_eq!(archive.len(), 2);
        let mut wav_entry = archive.by_name("master.wav").unwrap();
        let mut buf = Vec::new();
        wav_entry.read_to_end(&mut buf).unwrap();
        assert_eq!(buf, b"RIFF-fake");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pack_folder_accepts_the_source_folder_as_destination() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("song-maker-pack-self-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("master.wav");
        let json = dir.join("master.json");
        std::fs::write(&audio, b"RIFF-fake").unwrap();
        std::fs::write(&json, br#"{"bitDepth":16}"#).unwrap();
        let files = vec![
            (audio.clone(), "master.wav".into()),
            (json.clone(), "master.json".into()),
        ];

        write_export_pack_to_destination("folder", &dir, &files).unwrap();

        assert_eq!(std::fs::read(audio).unwrap(), b"RIFF-fake");
        assert_eq!(std::fs::read(json).unwrap(), br#"{"bitDepth":16}"#);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod playback_tests {
    use super::*;

    #[test]
    fn loop_take_uses_selected_recording_even_if_first_file_is_missing() {
        let folder = Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut mix = crate::mix::empty_mix("mix");
        let mut track = crate::mix::append_user_audio_takes(
            &mut mix,
            &[
                ("missing.wav", "a", 100, "first"),
                ("Cargo.toml", "b", 100, "last"),
            ],
            "takes",
            0,
            None,
        );
        let stem = playback_stem(folder, &mix, &track).unwrap().unwrap();
        assert_eq!(Path::new(&stem.path), folder.join("Cargo.toml"));
        assert_eq!(stem.source_paths["Cargo.toml"], stem.path);
        assert_eq!(stem.source_paths.len(), 2);
        track.clips[0].take_active = true;
        track.clips[1].take_active = false;
        assert!(playback_stem(folder, &mix, &track).is_err());
    }
}
