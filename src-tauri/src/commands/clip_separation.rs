use super::separation::{separate_with_audio_cpp, verify_bs_roformer};
use super::shared::{alias_instrumental_to_other, find_stem_file};
use super::{push_undo, AppState};
use crate::library::{load_project, load_settings, project_folder};
use crate::mix::{new_mix_from_separation, resolve_clip_path};
use crate::models::{BanditStem, Clip, MixDoc, MixTrack};
use crate::paths::atomic_write_json;
use crate::pins::{SAMPLE_RATE, SEPARATOR_SAMPLE_RATE};
use crate::resample::resample_soxr;
use hound::{SampleFormat, WavReader, WavSpec, WavWriter};
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

const CHANGED: &str = "CLIP_SEPARATION_CHANGED";
const UNSUPPORTED: &str = "CLIP_SEPARATION_UNSUPPORTED";
const BOUNDS: &str = "CLIP_SEPARATION_BOUNDS";

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeparateMixClip {
    mix_id: String,
    track_id: String,
    clip_id: String,
    source_sha256: String,
    start_ms: i64,
    offset_ms: i64,
    duration_ms: i64,
    model: String,
}

struct ClipSeparation {
    clip: Clip,
    key: Uuid,
    staging: PathBuf,
    destination: PathBuf,
    destination_created: bool,
    published: bool,
}

impl Drop for ClipSeparation {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.staging);
        if self.destination_created && !self.published {
            let _ = fs::remove_dir_all(&self.destination);
        }
    }
}

#[tauri::command]
pub async fn separate_mix_clip(
    state: tauri::State<'_, AppState>,
    id: String,
    request: SeparateMixClip,
) -> Result<MixDoc, String> {
    let roles = match request.model.as_str() {
        "htdemucs" => &["vocals", "drums", "bass", "other"][..],
        "bs_roformer" => &["vocals", "other"][..],
        "bandit_v2" => crate::bandit::ROLES,
        _ => return Err(UNSUPPORTED.into()),
    };
    if !valid_id(&id) || !valid_id(&request.mix_id) {
        return Err(CHANGED.into());
    }
    let folder = project_folder(&id);
    let folder_for_input = folder.clone();
    let request_for_input = request.clone();
    let _configuration = super::settings::guard_model_snapshot(&state)?;
    let settings = load_settings()?;
    let bandit = request.model == "bandit_v2";
    let cache_dir = PathBuf::from(&settings.cache_dir);
    if bandit && !crate::bandit::ready(&crate::bandit::runtime_dir(&cache_dir)) {
        return Err("BANDIT_RUNTIME_MISSING".into());
    }
    let queue = &state.queue;
    queue
        .run_exclusive(Some(id.clone()), "Préparation du clip audio", async {
            let bs_roformer = request.model == "bs_roformer";
            let (prepared, settings) = tokio::task::spawn_blocking(move || {
                if bs_roformer {
                    verify_bs_roformer(&settings)?;
                }
                let prepared = prepare_clip(&folder_for_input, &request_for_input)?;
                Ok::<_, String>((prepared, settings))
            })
            .await
            .map_err(|error| error.to_string())??;
            if queue.cancel_requested() {
                return Err("cancelled".into());
            }
            queue.set_state("separating", "Séparation du clip audio", Some(id.clone()));
            let separated = if bandit {
                state.server.shutdown();
                state.ace_step_lego.shutdown();
                crate::bandit::separate(
                    &cache_dir,
                    &prepared.staging,
                    &prepared.staging.join("stems"),
                    queue,
                )
                .await
            } else {
                if bs_roformer {
                    state.server.shutdown();
                }
                let server_url = state.server.ensure_started(&settings)?;
                if queue.cancel_requested() {
                    return Err("cancelled".into());
                }
                separate_with_audio_cpp(
                    &server_url,
                    &request.model,
                    &prepared.staging.join("input-44100.wav"),
                    &prepared.staging,
                )
                .await
            };
            if queue.cancel_requested() {
                return Err("cancelled".into());
            }
            separated?;
            queue.set_state(
                "importing_tracks",
                "Import des pistes du clip",
                Some(id.clone()),
            );
            let (mut prepared, tracks) = tokio::task::spawn_blocking(move || {
                let tracks = prepare_tracks(&prepared, roles, bs_roformer, bandit)?;
                Ok::<_, String>((prepared, tracks))
            })
            .await
            .map_err(|error| error.to_string())??;

            let lock = crate::project_transaction::lock_for(&folder);
            let _guard = lock.lock();
            let (path, mut mix) = load_active_mix(&folder, &request.mix_id)?;
            if validated_clip(&mix, &request)? != &prepared.clip {
                return Err(CHANGED.into());
            }
            let previous = serde_json::to_value(&mix).map_err(|error| error.to_string())?;
            mix.tracks.extend(tracks);
            queue.commit_if_not_cancelled(|| {
                fs::rename(prepared.staging.join("stems"), &prepared.destination)
                    .map_err(|error| error.to_string())?;
                prepared.destination_created = true;
                atomic_write_json(&path, &mix)?;
                prepared.published = true;
                push_undo(&state, &id, previous);
                Ok(mix)
            })
        })
        .await
}

pub(super) fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

pub(super) fn clip_stem_dir(group_id: Uuid) -> PathBuf {
    PathBuf::from(format!("user-audio/clip-stems-{group_id}"))
}

pub(super) fn load_active_mix(folder: &Path, mix_id: &str) -> Result<(PathBuf, MixDoc), String> {
    if load_project(folder)?.active_mix_id.as_deref() != Some(mix_id) {
        return Err(CHANGED.into());
    }
    let path = folder.join("mixes").join(format!("{mix_id}.json"));
    let mix = serde_json::from_reader(fs::File::open(&path).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    Ok((path, mix))
}

fn validated_clip<'a>(mix: &'a MixDoc, request: &SeparateMixClip) -> Result<&'a Clip, String> {
    let track = mix
        .tracks
        .iter()
        .find(|track| track.id == request.track_id)
        .ok_or(CHANGED)?;
    let clip = track
        .clips
        .iter()
        .find(|clip| clip.id == request.clip_id)
        .ok_or(CHANGED)?;
    if clip.source_sha256 != request.source_sha256
        || clip.start_ms != request.start_ms
        || clip.offset_ms != request.offset_ms
        || clip.duration_ms != request.duration_ms
    {
        return Err(CHANGED.into());
    }
    if track.locked
        || track.role.eq_ignore_ascii_case("midi")
        || !clip.take_active
        || transformed(clip)
    {
        return Err(UNSUPPORTED.into());
    }
    if clip.offset_ms < 0 || clip.start_ms < 0 || clip.duration_ms <= 0 {
        return Err(BOUNDS.into());
    }
    Ok(clip)
}

pub(super) fn transformed(clip: &Clip) -> bool {
    clip.processing_enabled
        && (clip.follow_project_tempo
            || clip.time_stretch_ratio != 1.0
            || clip.pitch_semitones != 0.0)
}

fn prepare_clip(folder: &Path, request: &SeparateMixClip) -> Result<ClipSeparation, String> {
    let clip = {
        let lock = crate::project_transaction::lock_for(folder);
        let _guard = lock.lock();
        let (_, mix) = load_active_mix(folder, &request.mix_id)?;
        validated_clip(&mix, request)?.clone()
    };
    let source = resolve_clip_path(folder, &clip);
    if !source
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("wav"))
    {
        return Err(UNSUPPORTED.into());
    }
    let root = folder.canonicalize().map_err(|error| error.to_string())?;
    if !source
        .canonicalize()
        .map_err(|_| UNSUPPORTED)?
        .starts_with(&root)
    {
        return Err(UNSUPPORTED.into());
    }
    let user_audio = folder.join("user-audio");
    fs::create_dir_all(&user_audio).map_err(|error| error.to_string())?;
    if !user_audio
        .canonicalize()
        .map_err(|error| error.to_string())?
        .starts_with(&root)
    {
        return Err(UNSUPPORTED.into());
    }
    let key = Uuid::new_v4();
    let staging = folder.join(format!(".clip-separation-{key}"));
    fs::create_dir(&staging).map_err(|error| error.to_string())?;
    let prepared = ClipSeparation {
        clip,
        key,
        staging,
        destination: folder.join(clip_stem_dir(key)),
        destination_created: false,
        published: false,
    };
    let crop = prepared.staging.join("clip.wav");
    write_clip_range(
        &source,
        &crop,
        prepared.clip.offset_ms,
        prepared.clip.duration_ms,
    )?;
    if request.model != "bandit_v2" {
        resample_soxr(
            &crop,
            &prepared.staging.join("stems/original.wav"),
            SAMPLE_RATE,
        )?;
    }
    let (path, rate) = if request.model == "bandit_v2" {
        ("stems/original.wav", SAMPLE_RATE)
    } else {
        ("input-44100.wav", SEPARATOR_SAMPLE_RATE)
    };
    resample_soxr(&crop, &prepared.staging.join(path), rate)?;
    Ok(prepared)
}

pub(super) fn frame_at(ms: i64, rate: u32) -> Result<u32, String> {
    let frames = ms.checked_mul(i64::from(rate)).ok_or(BOUNDS)? / 1000;
    u32::try_from(frames).map_err(|_| BOUNDS.into())
}

fn write_clip_range(
    source: &Path,
    output: &Path,
    offset_ms: i64,
    duration_ms: i64,
) -> Result<(), String> {
    let mut input = WavReader::open(source).map_err(|error| error.to_string())?;
    let spec = input.spec();
    if !(1..=2).contains(&spec.channels) {
        return Err(UNSUPPORTED.into());
    }
    let start = frame_at(offset_ms, spec.sample_rate)?;
    let end = frame_at(
        offset_ms.checked_add(duration_ms).ok_or(BOUNDS)?,
        spec.sample_rate,
    )?;
    if end <= start || end > input.duration() {
        return Err(BOUNDS.into());
    }
    input.seek(start).map_err(|error| error.to_string())?;
    let stereo = WavSpec {
        channels: 2,
        ..spec
    };
    let mut wav = WavWriter::create(output, stereo).map_err(|error| error.to_string())?;
    let count = (end - start) as usize * usize::from(spec.channels);
    match spec.sample_format {
        SampleFormat::Float => copy_samples(
            input.samples::<f32>().take(count),
            &mut wav,
            spec.channels == 1,
        )?,
        SampleFormat::Int => copy_samples(
            input.samples::<i32>().take(count),
            &mut wav,
            spec.channels == 1,
        )?,
    }
    wav.finalize().map_err(|error| error.to_string())
}

fn copy_samples<S: hound::Sample + Copy>(
    samples: impl Iterator<Item = Result<S, hound::Error>>,
    output: &mut WavWriter<std::io::BufWriter<fs::File>>,
    mono: bool,
) -> Result<(), String> {
    for sample in samples {
        let sample = sample.map_err(|error| error.to_string())?;
        output
            .write_sample(sample)
            .map_err(|error| error.to_string())?;
        if mono {
            output
                .write_sample(sample)
                .map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

fn prepare_tracks(
    prepared: &ClipSeparation,
    roles: &[&str],
    bs_roformer: bool,
    bandit: bool,
) -> Result<Vec<MixTrack>, String> {
    let output = prepared.staging.join("stems");
    if bs_roformer {
        alias_instrumental_to_other(&prepared.staging)?;
    }
    let duration_ms = prepared.clip.duration_ms;
    let expected_frames = frame_at(duration_ms, SAMPLE_RATE)?;
    let mut stems = Vec::new();
    for role in roles {
        let name = format!("{role}-48000.wav");
        let path = output.join(&name);
        if !bandit {
            let raw = find_stem_file(&prepared.staging, role)?;
            resample_soxr(&raw, &path, SAMPLE_RATE)?;
        }
        let frames = WavReader::open(&path)
            .map_err(|error| error.to_string())?
            .duration();
        if frames == 0 || frames.abs_diff(expected_frames) > 2 {
            return Err(format!("Durée inattendue pour la piste {role}."));
        }
        stems.push((
            role.to_string(),
            PathBuf::from(format!("{}/{name}", clip_stem_dir(prepared.key).display())),
            crate::hashutil::sha256_file(&path)?,
            duration_ms,
        ));
    }
    let mut tracks = new_mix_from_separation("", "", &stems, false).tracks;
    for track in &mut tracks {
        track.id = format!("trk-clip-{}-{}", prepared.key, track.role);
        track.mute = true;
        // This is an arrangement track, retained when running a whole-take separation.
        track.ai_separated = false;
        if bs_roformer && track.role == "other" {
            track.name = "Instrumental".into();
        }
        if bandit {
            track.bandit = Some(BanditStem {
                group_id: prepared.key,
                source_clip_id: prepared.clip.id.clone(),
                duration_ms,
            });
        }
        let clip = &mut track.clips[0];
        clip.track_id.clone_from(&track.id);
        clip.start_ms = prepared.clip.start_ms;
        clip.gain_db = prepared.clip.gain_db;
        clip.fade_in_ms = prepared.clip.fade_in_ms;
        clip.fade_out_ms = prepared.clip.fade_out_ms;
    }
    Ok(tracks)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crops_a_mono_wav_at_source_offset_and_rejects_an_overrun() {
        let folder = std::env::temp_dir().join(format!("song-maker-clip-test-{}", Uuid::new_v4()));
        fs::create_dir(&folder).unwrap();
        let source = folder.join("source.wav");
        let mut wav = WavWriter::create(
            &source,
            WavSpec {
                channels: 1,
                sample_rate: 48_000,
                bits_per_sample: 16,
                sample_format: SampleFormat::Int,
            },
        )
        .unwrap();
        for sample in 0..240_i16 {
            wav.write_sample(sample).unwrap();
        }
        wav.finalize().unwrap();
        let crop = folder.join("clip.wav");
        write_clip_range(&source, &crop, 2, 2).unwrap();
        let mut wav = WavReader::open(crop).unwrap();
        assert_eq!(wav.spec().channels, 2);
        assert_eq!(wav.duration(), 96);
        let samples = wav.samples::<i16>().collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(
            samples,
            (96..192)
                .flat_map(|sample| [sample, sample])
                .collect::<Vec<_>>()
        );
        assert_eq!(
            write_clip_range(&source, &folder.join("invalid.wav"), 4, 2),
            Err(BOUNDS.into())
        );
        drop(wav);
        fs::remove_dir_all(folder).unwrap();
    }
}
