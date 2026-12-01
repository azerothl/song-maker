use super::clip_separation::{frame_at, load_active_mix, transformed, valid_id};
use crate::library::project_folder;
use crate::mix::{db_to_linear, fade_gain, resolve_clip_path, write_interleaved_f32_wav_to};
use crate::models::{Clip, MixDoc};
use crate::paths::atomic_write_json;
use crate::pins::SAMPLE_RATE;
use base64::Engine as _;
use hound::{SampleFormat, WavReader, WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufWriter, Cursor, Seek, Write};
use std::path::{Path, PathBuf};

const CHANGED: &str = "TIMED_CLIPS_CHANGED";
const PREVIEW_MS: i64 = 10_000;

#[derive(Serialize, Deserialize, Hash, PartialEq, Eq)]
pub struct TimedClip {
    clip_id: String,
    track: String,
    track_id: String,
    filename: String,
    start_ms: i64,
    duration_ms: i64,
    source_offset_ms: i64,
}

fn entries(mix: &MixDoc) -> impl Iterator<Item = (TimedClip, &Clip)> {
    mix.tracks
        .iter()
        .flat_map(|track| {
            track.clips.iter().filter_map(move |clip| {
                (track.role != "midi"
                    && clip.take_active
                    && !clip.source_path.is_empty()
                    && clip.start_ms >= 0
                    && clip.offset_ms >= 0
                    && clip.duration_ms > 0)
                    .then_some((track, clip))
            })
        })
        .enumerate()
        .map(|(index, (track, clip))| {
            let slug: String = track
                .name
                .chars()
                .take(48)
                .map(|character| {
                    if character.is_ascii_alphanumeric() || character == '-' {
                        character
                    } else {
                        '_'
                    }
                })
                .collect();
            let slug = slug.trim_matches('_');
            let slug = if slug.is_empty() { "clip" } else { slug };
            (
                TimedClip {
                    clip_id: clip.id.clone(),
                    track: track.name.clone(),
                    track_id: track.id.clone(),
                    filename: format!("{:03}-{slug}.wav", index + 1),
                    start_ms: clip.start_ms,
                    duration_ms: clip.duration_ms,
                    source_offset_ms: clip.offset_ms,
                },
                clip,
            )
        })
}

fn load_for_export(id: &str, mix_id: &str) -> Result<(PathBuf, MixDoc), String> {
    if !valid_id(id) || !valid_id(mix_id) {
        return Err(CHANGED.into());
    }
    let folder = project_folder(id);
    let lock = crate::project_transaction::lock_for(&folder);
    let _guard = lock.lock();
    let (_, mix) = load_active_mix(&folder, mix_id).map_err(|_| CHANGED)?;
    Ok((folder, mix))
}

#[derive(Serialize)]
pub struct TimedClipPlan {
    #[serde(flatten)]
    entry: TimedClip,
    #[serde(skip_serializing_if = "Option::is_none")]
    processing: Option<ClipProcessing>,
}

#[derive(Serialize)]
struct ClipProcessing {
    path: Option<String>,
    clip: Clip,
}

#[tauri::command]
pub fn plan_timed_clips(id: String, mix_id: String) -> Result<Vec<TimedClipPlan>, String> {
    let (folder, mix) = load_for_export(&id, &mix_id)?;
    Ok(entries(&mix)
        .map(|(entry, clip)| {
            let processing = transformed(clip).then(|| ClipProcessing {
                path: source_in_project(&folder, clip)
                    .ok()
                    .map(|path| path.display().to_string()),
                clip: clip.clone(),
            });
            TimedClipPlan { entry, processing }
        })
        .collect())
}

#[tauri::command]
pub async fn export_timed_clips(
    id: String,
    mix_id: String,
    selection: Vec<TimedClip>,
    processed: HashMap<String, String>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let (folder, mix) = load_for_export(&id, &mix_id)?;
        export(&folder, &mix, &selection, &processed).map(|path| path.display().to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn preview_timed_clip(
    id: String,
    mix_id: String,
    selection: TimedClip,
    processed: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    tokio::task::spawn_blocking(move || {
        let (folder, mix) = load_for_export(&id, &mix_id)?;
        let bytes = preview(&folder, &mix, &selection, processed.as_deref())?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|error| error.to_string())?
}

fn preview(
    folder: &Path,
    mix: &MixDoc,
    selection: &TimedClip,
    processed: Option<&str>,
) -> Result<Vec<u8>, String> {
    let (_, clip) = entries(mix)
        .find(|(entry, _)| entry == selection)
        .ok_or(CHANGED)?;
    let mut bytes = Vec::new();
    render_timed_clip(
        folder,
        clip,
        processed,
        Some(PREVIEW_MS),
        Cursor::new(&mut bytes),
    )?;
    Ok(bytes)
}

fn export(
    folder: &Path,
    mix: &MixDoc,
    selection: &[TimedClip],
    processed: &HashMap<String, String>,
) -> Result<PathBuf, String> {
    let selected: HashSet<_> = selection.iter().collect();
    let clips: Vec<_> = entries(mix)
        .filter(|(entry, _)| selected.contains(entry))
        .collect();
    if clips.is_empty() || clips.len() != selected.len() {
        return Err(CHANGED.into());
    }
    let exports = folder.join("exports");
    fs::create_dir_all(&exports).map_err(|error| error.to_string())?;
    if !exports
        .canonicalize()
        .map_err(|error| error.to_string())?
        .starts_with(folder.canonicalize().map_err(|error| error.to_string())?)
    {
        return Err(CHANGED.into());
    }
    let key = uuid::Uuid::new_v4();
    let staging = exports.join(format!(".timed-clips-{key}"));
    let destination = exports.join(format!("timed-clips-{key}"));
    fs::create_dir(&staging).map_err(|error| error.to_string())?;
    let result = (|| {
        for (entry, clip) in &clips {
            let file = fs::File::create(staging.join(&entry.filename))
                .map_err(|error| error.to_string())?;
            render_timed_clip(
                folder,
                clip,
                processed.get(&entry.filename).map(String::as_str),
                None,
                BufWriter::new(file),
            )
            .map_err(|error| format!("{} · {}: {error}", entry.track, entry.filename))?;
        }
        let manifest: Vec<_> = clips.iter().map(|(entry, _)| entry).collect();
        atomic_write_json(
            &staging.join("manifest.json"),
            &serde_json::json!({
                "version": 1, "time_unit": "ms", "clips": manifest
            }),
        )?;
        fs::write(staging.join("manifest.csv"), csv(&manifest))
            .map_err(|error| error.to_string())?;
        fs::rename(&staging, &destination).map_err(|error| error.to_string())?;
        Ok(destination)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

fn csv(entries: &[&TimedClip]) -> String {
    fn quoted(text: &str) -> String {
        format!("\"{}\"", text.replace('"', "\"\""))
    }
    let mut csv =
        "filename,track,track_id,clip_id,start_ms,duration_ms,source_offset_ms\r\n".to_string();
    for entry in entries {
        csv.push_str(&format!(
            "{},{},{},{},{},{},{}\r\n",
            quoted(&entry.filename),
            quoted(&entry.track),
            quoted(&entry.track_id),
            quoted(&entry.clip_id),
            entry.start_ms,
            entry.duration_ms,
            entry.source_offset_ms
        ));
    }
    csv
}

fn source_in_project(folder: &Path, clip: &Clip) -> Result<PathBuf, String> {
    let path = resolve_clip_path(folder, clip);
    let root = folder.canonicalize().map_err(|error| error.to_string())?;
    if !path
        .canonicalize()
        .map_err(|error| error.to_string())?
        .starts_with(root)
    {
        return Err("TIMED_CLIPS_OUTSIDE_PROJECT".into());
    }
    Ok(path)
}

fn render_timed_clip(
    folder: &Path,
    clip: &Clip,
    processed: Option<&str>,
    limit_ms: Option<i64>,
    output: impl Write + Seek,
) -> Result<(), String> {
    let path = source_in_project(folder, clip)?;
    let rendered_ms = limit_ms.map_or(clip.duration_ms, |limit| limit.min(clip.duration_ms));
    if transformed(clip) {
        write_processed_clip(processed.ok_or(CHANGED)?, rendered_ms, output)
    } else {
        render_clip(&path, clip, rendered_ms, output)
    }
}

fn write_processed_clip(
    pcm: &str,
    duration_ms: i64,
    output: impl Write + Seek,
) -> Result<(), String> {
    let expected_bytes = (frame_at(duration_ms, SAMPLE_RATE)? as usize)
        .checked_mul(8)
        .ok_or(CHANGED)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(pcm)
        .map_err(|_| CHANGED)?;
    if bytes.len() != expected_bytes {
        return Err(CHANGED.into());
    }
    write_interleaved_f32_wav_to(&bytes, SAMPLE_RATE, 2, || Ok(output))
}

fn render_clip(
    path: &Path,
    clip: &Clip,
    rendered_ms: i64,
    output: impl Write + Seek,
) -> Result<(), String> {
    let mut input = WavReader::open(path).map_err(|error| error.to_string())?;
    let spec = input.spec();
    if !(1..=2).contains(&spec.channels) {
        return Err("TIMED_CLIPS_CHANNELS".into());
    }
    let rate = spec.sample_rate;
    let offset = frame_at(clip.offset_ms, rate)?;
    let duration = frame_at(clip.duration_ms, rate)?.max(1);
    let rendered = frame_at(rendered_ms, rate)?.max(1);
    let fade_in = frame_at(clip.fade_in_ms.max(0), rate)?.min(duration);
    let fade_out = frame_at(clip.fade_out_ms.max(0), rate)?.min(duration - fade_in);
    input
        .seek(offset.min(input.duration()))
        .map_err(|error| error.to_string())?;
    let mut writer = WavWriter::new(
        output,
        WavSpec {
            channels: spec.channels,
            sample_rate: rate,
            bits_per_sample: 24,
            sample_format: SampleFormat::Int,
        },
    )
    .map_err(|error| error.to_string())?;
    let full_scale = (1_u64 << (spec.bits_per_sample - 1)) as f32;
    let mut samples: Box<dyn Iterator<Item = Result<f32, hound::Error>>> = match spec.sample_format
    {
        SampleFormat::Float => Box::new(input.samples::<f32>()),
        SampleFormat::Int => Box::new(
            input
                .samples::<i32>()
                .map(|sample| sample.map(|value| value as f32 / full_scale)),
        ),
    };
    let level = db_to_linear(clip.gain_db);
    for frame in 0..rendered {
        let gain = level
            * fade_gain(
                frame as usize,
                duration as usize,
                fade_in as usize,
                fade_out as usize,
            );
        for _ in 0..spec.channels {
            let sample = samples
                .next()
                .transpose()
                .map_err(|error| error.to_string())?
                .unwrap_or(0.0);
            let pcm = ((gain * sample).clamp(-1.0, 1.0) * 8_388_607.0).round() as i32;
            writer
                .write_sample(pcm)
                .map_err(|error| error.to_string())?;
        }
    }
    writer.finalize().map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mix::new_mix_from_separation;

    #[test]
    fn exports_trimmed_clips_without_leading_silence_and_preserves_overlap_in_manifests() {
        let project =
            std::env::temp_dir().join(format!("song-maker-timed-clips-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&project).unwrap();
        let folder = project.as_path();
        let source = "input.wav";
        let mut writer = WavWriter::create(
            folder.join(source),
            WavSpec {
                channels: 1,
                sample_rate: 48_000,
                bits_per_sample: 16,
                sample_format: SampleFormat::Int,
            },
        )
        .unwrap();
        for index in 0..4_800 {
            writer.write_sample(index as i16).unwrap();
        }
        writer.finalize().unwrap();

        let mut mix = new_mix_from_separation(
            "mix-v001",
            "",
            &[("vocals".into(), source.into(), "hash".into(), 100)],
            false,
        );
        let track = &mut mix.tracks[0];
        track.name = "Voix,\"test\"".into();
        track.clips[0].start_ms = 80;
        track.clips[0].offset_ms = 10;
        track.clips[0].duration_ms = 40;
        let mut overlapping = track.clips[0].clone();
        overlapping.id = "overlap".into();
        overlapping.start_ms = 110;
        overlapping.offset_ms = 20;
        overlapping.duration_ms = 25;
        track.clips.push(overlapping);

        let selection: Vec<_> = entries(&mix).map(|(entry, _)| entry).collect();
        let directory = export(folder, &mix, &selection, &HashMap::new()).unwrap();
        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(directory.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest["time_unit"], "ms");
        assert_ne!(selection[0].filename, selection[1].filename);
        let mut arrangement = vec![0i32; 48 * 135];
        let mut expected = vec![0i32; arrangement.len()];
        for (index, (position, offset, duration)) in
            [(80, 10, 40), (110, 20, 25)].into_iter().enumerate()
        {
            let item = &manifest["clips"][index];
            assert_eq!(item["start_ms"], position);
            assert_eq!(item["source_offset_ms"], offset);
            assert_eq!(item["duration_ms"], duration);
            let name = item["filename"].as_str().unwrap();
            let bytes = preview(folder, &mix, &selection[index], None).unwrap();
            assert_eq!(bytes, fs::read(directory.join(name)).unwrap());
            let mut wav = WavReader::new(Cursor::new(bytes)).unwrap();
            assert_eq!(wav.duration(), duration * 48);
            for (frame, sample) in wav.samples::<i32>().enumerate() {
                let timeline = position as usize * 48 + frame;
                arrangement[timeline] += sample.unwrap();
                let input = offset as usize * 48 + frame;
                expected[timeline] += (input as f32 / 32_768.0 * 8_388_607.0).round() as i32;
            }
        }
        assert_eq!(arrangement, expected);
        assert!(arrangement[..80 * 48].iter().all(|sample| *sample == 0));
        let csv = fs::read_to_string(directory.join("manifest.csv")).unwrap();
        assert!(csv.contains(r#""Voix,""test""""#));
        assert!(csv.contains(",110,25,20\r\n"));

        mix.tracks[0].clips[1].source_path = "missing.wav".into();
        assert!(export(folder, &mix, &selection, &HashMap::new()).is_err());
        assert_eq!(fs::read_dir(folder.join("exports")).unwrap().count(), 1);
        fs::remove_dir_all(&project).unwrap();
    }
}
