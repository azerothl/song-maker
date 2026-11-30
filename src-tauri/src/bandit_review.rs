use crate::pins::SAMPLE_RATE;
use hound::{SampleFormat, WavReader};
use std::path::Path;

const BLOCK_MS: usize = 20;
const BLOCK_FRAMES: usize = SAMPLE_RATE as usize * BLOCK_MS / 1000;
const CUTOFFS: [f32; 6] = [80., 250., 700., 2000., 5500., 10_000.];
const BANDS: usize = CUTOFFS.len() - 1;
const BASELINE: usize = 24;
const MAX_SUGGESTIONS: usize = 8;

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BanditSuggestion {
    start_ms: usize,
    end_ms: usize,
}

#[derive(Clone, Copy, Default)]
struct Band {
    music: f32,
    sfx: f32,
    shared: f32,
}

pub fn suggest(
    music: &Path,
    sfx: &Path,
    duration_ms: usize,
) -> Result<Vec<BanditSuggestion>, hound::Error> {
    let mut music = WavReader::open(music)?;
    let mut sfx = WavReader::open(sfx)?;
    let spec = music.spec();
    let frames = music.duration().min(sfx.duration()) as usize;
    let expected_frames = duration_ms.saturating_mul(SAMPLE_RATE as usize) / 1000;
    if spec != sfx.spec()
        || music.duration() != sfx.duration()
        || frames.abs_diff(expected_frames) > 2
        || spec.sample_rate != SAMPLE_RATE
        || spec.channels != 2
        || spec.sample_format != SampleFormat::Float
        || spec.bits_per_sample != 32
    {
        return Err(hound::Error::FormatError("incompatible Bandit stems"));
    }

    // Measure both channels independently so out-of-phase effects survive stereo analysis.
    let alpha = CUTOFFS.map(|hz| 1. - (-std::f32::consts::TAU * hz / SAMPLE_RATE as f32).exp());
    let mut music_filter = [[0.; CUTOFFS.len()]; 2];
    let mut sfx_filter = music_filter;
    let mut music = music.samples::<f32>();
    let mut sfx = sfx.samples::<f32>();
    let mut blocks = Vec::with_capacity(frames.div_ceil(BLOCK_FRAMES));
    for offset in (0..frames).step_by(BLOCK_FRAMES) {
        let count = (frames - offset).min(BLOCK_FRAMES);
        let mut block = [Band::default(); BANDS];
        for sample in 0..count * 2 {
            let channel = sample % 2;
            let m = music.next().ok_or(hound::Error::IoError(
                std::io::ErrorKind::UnexpectedEof.into(),
            ))??;
            let s = sfx.next().ok_or(hound::Error::IoError(
                std::io::ErrorKind::UnexpectedEof.into(),
            ))??;
            if !m.is_finite() || !s.is_finite() {
                return Err(hound::Error::FormatError("non-finite Bandit audio"));
            }
            let mf = &mut music_filter[channel];
            let sf = &mut sfx_filter[channel];
            for (index, alpha) in alpha.iter().enumerate() {
                mf[index] += alpha * (m - mf[index]);
                sf[index] += alpha * (s - sf[index]);
            }
            for (index, band) in block.iter_mut().enumerate() {
                let m = mf[index + 1] - mf[index];
                let s = sf[index + 1] - sf[index];
                band.music += m * m;
                band.sfx += s * s;
                band.shared += m * s;
            }
        }
        let scale = (BLOCK_FRAMES * 2) as f32;
        blocks.push(block.map(|band| Band {
            music: band.music / scale,
            sfx: band.sfx / scale,
            shared: band.shared / scale,
        }));
    }
    Ok(find_passages(&blocks, duration_ms))
}

fn find_passages(blocks: &[[Band; BANDS]], duration_ms: usize) -> Vec<BanditSuggestion> {
    // Correlation over 100 ms identifies the same signal appearing in both outputs.
    // Require a local rise in at least two bands to reject steady bleed and isolated tones.
    let averaged: Vec<[Band; BANDS]> = (0..blocks.len())
        .map(|index| {
            let mut average = [Band::default(); BANDS];
            for block in &blocks[index.saturating_sub(2)..(index + 3).min(blocks.len())] {
                for (band, next) in average.iter_mut().zip(block) {
                    band.music += next.music / 5.;
                    band.sfx += next.sfx / 5.;
                    band.shared += next.shared / 5.;
                }
            }
            average
        })
        .collect();
    let scores: Vec<f32> = averaged
        .iter()
        .enumerate()
        .map(|(index, block)| {
            let history = &averaged[index.saturating_sub(BASELINE)..index.saturating_sub(4)];
            let mut score = 0.;
            let mut bands = 0;
            for (i, band) in block.iter().enumerate() {
                let share = band.music / (band.music + band.sfx).max(1e-14);
                let correlation = band.shared / (band.music * band.sfx).sqrt().max(1e-14);
                if band.music < 1e-6 || band.sfx < 2.5e-8 || share < 0.2 || correlation < 0.32 {
                    continue;
                }
                let mut values = [0.; BASELINE];
                for (value, previous) in values.iter_mut().zip(history) {
                    *value = previous[i].shared.max(0.);
                }
                let baseline = if history.is_empty() {
                    0.
                } else {
                    let (_, median, _) = values[..history.len()]
                        .select_nth_unstable_by(history.len() / 2, f32::total_cmp);
                    *median
                };
                let rise = (band.shared + 1e-7) / (baseline + 1e-7);
                if rise >= 1.8 {
                    bands += 1;
                    score += correlation * rise.log2().min(5.) * share.sqrt();
                }
            }
            if bands >= 2 {
                score
            } else {
                0.
            }
        })
        .collect();
    let mut peaks: Vec<_> = scores
        .iter()
        .copied()
        .enumerate()
        .filter(|&(index, score)| {
            score >= 1.
                && (index == 0 || score > scores[index - 1])
                && scores.get(index + 1).is_none_or(|next| score >= *next)
        })
        .collect();
    peaks.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut suggestions: Vec<BanditSuggestion> = Vec::new();
    for (index, score) in peaks {
        // Include the nearby decay without extending a proposal across a long passage.
        let mut end = index + 1;
        while end < (index + 16).min(scores.len()) && scores[end] >= score * 0.35 {
            end += 1;
        }
        let start_ms = (index * BLOCK_MS).saturating_sub(160);
        let end_ms = (end * BLOCK_MS + 300).min(duration_ms);
        if end_ms <= start_ms
            || suggestions
                .iter()
                .any(|other| other.start_ms < end_ms && other.end_ms > start_ms)
        {
            continue;
        }
        suggestions.push(BanditSuggestion { start_ms, end_ms });
        if suggestions.len() == MAX_SUGGESTIONS {
            break;
        }
    }
    suggestions.sort_by_key(|passage| passage.start_ms);
    suggestions
}

#[cfg(test)]
mod tests {
    use super::*;
    use hound::{WavSpec, WavWriter};

    #[test]
    fn suggests_shared_impact_and_ignores_music_and_effects_confined_to_one_stem() {
        let folder = std::env::temp_dir().join(format!("bandit-review-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        let music = folder.join("music.wav");
        let sfx = folder.join("sfx.wav");
        let spec = WavSpec {
            channels: 2,
            sample_rate: SAMPLE_RATE,
            bits_per_sample: 32,
            sample_format: SampleFormat::Float,
        };
        let mut m = WavWriter::create(&music, spec).unwrap();
        let mut s = WavWriter::create(&sfx, spec).unwrap();
        let mut noise = 1234567u32;
        for i in 0..SAMPLE_RATE * 3 {
            let t = i as f32 / SAMPLE_RATE as f32;
            noise = noise.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let noise = noise as f32 / u32::MAX as f32 - 0.5;
            let tone = (std::f32::consts::TAU * 220. * t).sin() * 0.03;
            let attack = |start: f32| {
                if (start..start + 0.13).contains(&t) {
                    noise * (1. - (t - start) / 0.13)
                } else {
                    0.
                }
            };
            for polarity in [1., -1.] {
                m.write_sample(tone + polarity * (attack(0.55) * 0.5 + attack(1.45) * 0.36))
                    .unwrap();
                s.write_sample(polarity * (attack(1.45) * 0.18 + attack(2.4) * 0.5))
                    .unwrap();
            }
        }
        m.finalize().unwrap();
        s.finalize().unwrap();
        let hints = suggest(&music, &sfx, 3000);
        let mismatched = suggest(&music, &sfx, 2500);
        std::fs::remove_dir_all(&folder).unwrap();
        let hints = hints.unwrap();
        assert_eq!(hints.len(), 1, "{hints:?}");
        assert!(
            hints[0].start_ms <= 1450 && hints[0].end_ms >= 1550,
            "{hints:?}"
        );
        assert!(mismatched.is_err());
    }
}
