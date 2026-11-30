use super::clip_separation::{clip_stem_dir, frame_at, load_active_mix, transformed, valid_id};
use super::{push_undo, AppState};
use crate::bandit::{ready, runtime_dir, ROLES};
use crate::bandit_review::{self, BanditSuggestion};
use crate::hashutil::sha256_file;
use crate::library::{load_settings, project_folder};
use crate::mix::resolve_clip_path;
use crate::models::{Clip, MixDoc};
use crate::paths::atomic_write_json;
use crate::pins::SAMPLE_RATE;
use hound::{SampleFormat, WavReader, WavWriter};
use std::collections::BTreeMap;
use std::fs;
use std::ops::Range;
use std::path::{Path, PathBuf};
use tauri::Manager;
use uuid::Uuid;

const CHANGED: &str = "BANDIT_TRACKS_CHANGED";
const BOUNDS: &str = "BANDIT_PASSAGE_BOUNDS";

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BanditStatus {
    ready: bool,
    cache_dir: String,
}

#[tauri::command]
pub fn bandit_status() -> Result<BanditStatus, String> {
    let cache_dir = load_settings()?.cache_dir;
    Ok(BanditStatus {
        ready: ready(&runtime_dir(Path::new(&cache_dir))),
        cache_dir,
    })
}

pub(super) fn originals(folder: &Path, mix: &MixDoc) -> BTreeMap<Uuid, String> {
    let mut groups = mix
        .tracks
        .iter()
        .filter_map(|track| track.bandit.as_ref())
        .peekable();
    if groups.peek().is_none() {
        return BTreeMap::new();
    }
    let Ok(root) = folder.canonicalize() else {
        return BTreeMap::new();
    };
    let mut originals = BTreeMap::new();
    for bandit in groups {
        originals.entry(bandit.group_id).or_insert_with(|| {
            let path = folder
                .join(clip_stem_dir(bandit.group_id))
                .join("original.wav");
            if path.is_file()
                && path
                    .canonicalize()
                    .is_ok_and(|path| path.starts_with(&root))
            {
                path.display().to_string()
            } else {
                String::new()
            }
        });
    }
    originals.retain(|_, path| !path.is_empty());
    originals
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestBanditPassages {
    mix_id: String,
    group_id: Uuid,
    music_sha256: String,
    sfx_sha256: String,
}

#[tauri::command]
pub async fn suggest_bandit_passages(
    id: String,
    request: SuggestBanditPassages,
) -> Result<Vec<BanditSuggestion>, String> {
    if !valid_id(&id) || !valid_id(&request.mix_id) {
        return Err(CHANGED.into());
    }
    tokio::task::spawn_blocking(move || {
        let folder = project_folder(&id);
        let lock = crate::project_transaction::lock_for(&folder);
        let (music, sfx, duration_ms) = {
            let _guard = lock.lock();
            let (_, mix) = load_active_mix(&folder, &request.mix_id)?;
            let (_, music) = find_clip(&mix, request.group_id, "music", &request.music_sha256)?;
            let (_, sfx) = find_clip(&mix, request.group_id, "sfx", &request.sfx_sha256)?;
            if music.start_ms != sfx.start_ms || music.duration_ms != sfx.duration_ms {
                return Err(CHANGED.into());
            }
            let (music_path, sfx_path) = stem_pair_paths(&folder, request.group_id, music, sfx)?;
            (music_path, sfx_path, music.duration_ms as usize)
        };
        // Edits write new WAV files, so the snapshot can be scanned without locking the project.
        bandit_review::suggest(&music, &sfx, duration_ms).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReclassifyBanditPassage {
    mix_id: String,
    group_id: Uuid,
    from_role: String,
    to_role: String,
    from_sha256: String,
    to_sha256: String,
    start_ms: i64,
    end_ms: i64,
}

#[tauri::command]
pub async fn reclassify_bandit_passage(
    app: tauri::AppHandle,
    id: String,
    request: ReclassifyBanditPassage,
) -> Result<MixDoc, String> {
    if !valid_id(&id)
        || !valid_id(&request.mix_id)
        || request.from_role == request.to_role
        || !ROLES.contains(&request.from_role.as_str())
        || !ROLES.contains(&request.to_role.as_str())
    {
        return Err(CHANGED.into());
    }
    tokio::task::spawn_blocking(move || {
        let folder = project_folder(&id);
        let lock = crate::project_transaction::lock_for(&folder);
        let _guard = lock.lock();
        let (mix_path, mut mix) = load_active_mix(&folder, &request.mix_id)?;
        let (from_index, from) = find_clip(
            &mix,
            request.group_id,
            &request.from_role,
            &request.from_sha256,
        )?;
        let (to_index, to) =
            find_clip(&mix, request.group_id, &request.to_role, &request.to_sha256)?;
        if from.start_ms != to.start_ms || from.duration_ms != to.duration_ms {
            return Err(CHANGED.into());
        }
        if request.start_ms < 0
            || request.end_ms <= request.start_ms
            || request.end_ms > from.duration_ms
        {
            return Err(BOUNDS.into());
        }
        let (from_path, to_path) = stem_pair_paths(&folder, request.group_id, from, to)?;
        let range =
            frame_at(request.start_ms, SAMPLE_RATE)?..frame_at(request.end_ms, SAMPLE_RATE)?;
        let previous = serde_json::to_value(&mix).map_err(|error| error.to_string())?;
        let edit = clip_stem_dir(request.group_id).join(format!("edit-{}", Uuid::new_v4()));
        let edit_dir = folder.join(&edit);
        fs::create_dir(&edit_dir).map_err(|error| error.to_string())?;
        let result = (|| {
            let from_wav = edit.join(format!("{}.wav", request.from_role));
            let to_wav = edit.join(format!("{}.wav", request.to_role));
            transfer_audio(
                &from_path,
                &to_path,
                &folder.join(&from_wav),
                &folder.join(&to_wav),
                range,
            )?;
            for (index, relative) in [(from_index, from_wav), (to_index, to_wav)] {
                let clip = &mut mix.tracks[index].clips[0];
                clip.source_sha256 = sha256_file(&folder.join(&relative))?;
                clip.source_path = relative.to_string_lossy().replace('\\', "/");
            }
            atomic_write_json(&mix_path, &mix)
        })();
        if let Err(error) = result {
            let _ = fs::remove_dir_all(&edit_dir);
            return Err(error);
        }
        push_undo(&app.state::<AppState>(), &id, previous);
        Ok(mix)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn find_clip<'a>(
    mix: &'a MixDoc,
    group: Uuid,
    role: &str,
    hash: &str,
) -> Result<(usize, &'a Clip), String> {
    let id = format!("trk-clip-{group}-{role}");
    let (index, track) = mix
        .tracks
        .iter()
        .enumerate()
        .find(|(_, track)| track.id == id)
        .ok_or(CHANGED)?;
    let meta = track
        .bandit
        .as_ref()
        .filter(|meta| meta.group_id == group)
        .ok_or(CHANGED)?;
    let [clip] = track.clips.as_slice() else {
        return Err(CHANGED.into());
    };
    if track.locked
        || track.role != role
        || clip.source_sha256 != hash
        || !clip.take_active
        || clip.offset_ms != 0
        || clip.duration_ms != meta.duration_ms
        || transformed(clip)
    {
        return Err(CHANGED.into());
    }
    Ok((index, clip))
}

fn stem_pair_paths(
    folder: &Path,
    group: Uuid,
    first: &Clip,
    second: &Clip,
) -> Result<(PathBuf, PathBuf), String> {
    let group_root = folder
        .join(clip_stem_dir(group))
        .canonicalize()
        .map_err(|_| CHANGED)?;
    if !group_root.starts_with(folder.canonicalize().map_err(|_| CHANGED)?) {
        return Err(CHANGED.into());
    }
    let first = member_path(folder, first, &group_root)?;
    let second = member_path(folder, second, &group_root)?;
    if first == second {
        return Err(CHANGED.into());
    }
    Ok((first, second))
}

fn member_path(folder: &Path, clip: &Clip, group: &Path) -> Result<PathBuf, String> {
    let path = resolve_clip_path(folder, clip)
        .canonicalize()
        .map_err(|_| CHANGED)?;
    if !path.starts_with(group) {
        return Err(CHANGED.into());
    }
    Ok(path)
}

fn transfer_audio(
    source: &Path,
    destination: &Path,
    new_source: &Path,
    new_destination: &Path,
    range: Range<u32>,
) -> Result<(), String> {
    fn write(
        source: &Path,
        destination: &Path,
        new_source: &Path,
        new_destination: &Path,
        range: Range<u32>,
    ) -> Result<(), hound::Error> {
        let mut source = WavReader::open(source)?;
        let mut destination = WavReader::open(destination)?;
        let spec = source.spec();
        if destination.spec() != spec
            || destination.duration() != source.duration()
            || spec.sample_rate != SAMPLE_RATE
            || spec.channels != 2
            || spec.sample_format != SampleFormat::Float
            || spec.bits_per_sample != 32
        {
            return Err(hound::Error::FormatError("incompatible Bandit stems"));
        }
        let end = range.end.min(source.duration());
        if end <= range.start || range.end.saturating_sub(end) > 2 {
            return Err(hound::Error::FormatError("invalid Bandit passage"));
        }
        let ramp = (SAMPLE_RATE / 200).min((end - range.start) / 4).max(1);
        let mut a = WavWriter::create(new_source, spec)?;
        let mut b = WavWriter::create(new_destination, spec)?;
        for (index, (src, dst)) in source
            .samples::<f32>()
            .zip(destination.samples::<f32>())
            .enumerate()
        {
            let frame = (index / usize::from(spec.channels)) as u32;
            let src = src?;
            let moved = if (range.start..end).contains(&frame) {
                let edge = (frame - range.start).min(end - 1 - frame);
                src * (edge as f32 / ramp as f32).min(1.0)
            } else {
                0.0
            };
            a.write_sample(src - moved)?;
            b.write_sample(dst? + moved)?;
        }
        a.finalize()?;
        b.finalize()
    }
    write(source, destination, new_source, new_destination, range)
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reclassification_preserves_the_sum_and_both_channels() {
        let folder =
            std::env::temp_dir().join(format!("song-maker-bandit-test-{}", Uuid::new_v4()));
        fs::create_dir(&folder).unwrap();
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: SAMPLE_RATE,
            bits_per_sample: 32,
            sample_format: SampleFormat::Float,
        };
        let source = folder.join("source.wav");
        let destination = folder.join("destination.wav");
        for (path, pair) in [(&source, [0.5_f32, -0.5]), (&destination, [0.25, 0.125])] {
            let mut wav = WavWriter::create(path, spec).unwrap();
            for _ in 0..800 {
                for sample in pair {
                    wav.write_sample(sample).unwrap();
                }
            }
            wav.finalize().unwrap();
        }
        let moved_source = folder.join("remaining.wav");
        let moved_destination = folder.join("combined.wav");
        transfer_audio(
            &source,
            &destination,
            &moved_source,
            &moved_destination,
            80..720,
        )
        .unwrap();
        let read = |path| {
            WavReader::open(path)
                .unwrap()
                .samples::<f32>()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        let (a, b) = (read(moved_source), read(moved_destination));
        assert_eq!(a.len(), 1600);
        assert_eq!(a.len(), b.len());
        assert_eq!(&a[..2], &[0.5, -0.5]);
        assert_eq!(&b[..2], &[0.25, 0.125]);
        assert_eq!(&a[800..802], &[0.0, 0.0]);
        assert_eq!(&b[800..802], &[0.75, -0.375]);
        assert_eq!(&a[1440..1442], &[0.5, -0.5]);
        for (index, (src, dst)) in a.iter().zip(&b).enumerate() {
            let expected = if index % 2 == 0 { 0.75 } else { -0.375 };
            assert!((src + dst - expected).abs() <= f32::EPSILON);
        }
        fs::remove_dir_all(folder).unwrap();
    }
}
