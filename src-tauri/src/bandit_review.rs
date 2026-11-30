use crate::pins::SAMPLE_RATE;
use hound::{SampleFormat, WavReader};
use std::ops::Range;
use std::path::Path;

mod tonal;

const BLOCK_MS: usize = 20;
const BLOCK_FRAMES: usize = SAMPLE_RATE as usize * BLOCK_MS / 1000;
const CUTOFFS: [f32; 6] = [80., 250., 700., 2000., 5500., 10_000.];
const BANDS: usize = CUTOFFS.len() - 1;
const BASELINE: usize = 24;
const MAX_SHARED_SUGGESTIONS: usize = 8;
const MAX_MUSIC_ONLY_SUGGESTIONS: usize = 4;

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
    let mut music_samples = music.samples::<f32>();
    let mut sfx = sfx.samples::<f32>();
    let mut blocks = Vec::with_capacity(frames.div_ceil(BLOCK_FRAMES));
    for offset in (0..frames).step_by(BLOCK_FRAMES) {
        let count = (frames - offset).min(BLOCK_FRAMES);
        let mut block = [Band::default(); BANDS];
        for sample in 0..count * 2 {
            let channel = sample % 2;
            let m = music_samples.next().ok_or(hound::Error::IoError(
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
    let mut tonal = tonal::TonalReview::new();
    find_passages(&blocks, duration_ms, |peak_ms| {
        tonal.likely_instrumental(&mut music, peak_ms)
    })
}

fn find_passages(
    blocks: &[[Band; BANDS]],
    duration_ms: usize,
    likely_instrumental: impl FnMut(usize) -> Result<bool, hound::Error>,
) -> Result<Vec<BanditSuggestion>, hound::Error> {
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
    let scores = shared_scores(&averaged);
    let mut peaks = local_peaks(&scores, 1.);
    sort_by_strength(&mut peaks);

    let mut suggestions = Vec::new();
    for (index, score) in peaks {
        let start_ms = (index * BLOCK_MS).saturating_sub(160);
        let end_ms = passage_end(&scores, index, score, 16) * BLOCK_MS + 300;
        add_passage(&mut suggestions, start_ms, end_ms, duration_ms);
        if suggestions.len() == MAX_SHARED_SUGGESTIONS {
            break;
        }
    }

    add_music_only_passages(
        &averaged,
        duration_ms,
        &mut suggestions,
        likely_instrumental,
    )?;
    suggestions.sort_by_key(|passage| passage.start_ms);
    Ok(suggestions)
}

fn shared_scores(averaged: &[[Band; BANDS]]) -> Vec<f32> {
    averaged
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
                let baseline =
                    median::<BASELINE>(history.iter().map(|previous| previous[i].shared.max(0.)));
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
        .collect()
}

fn local_peaks(scores: &[f32], minimum: f32) -> Vec<(usize, f32)> {
    scores
        .iter()
        .copied()
        .enumerate()
        .filter(|&(index, score)| {
            score >= minimum
                && (index == 0 || score > scores[index - 1])
                && scores.get(index + 1).is_none_or(|next| score >= *next)
        })
        .collect()
}

fn sort_by_strength(peaks: &mut [(usize, f32)]) {
    peaks.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
}

fn passage_end(scores: &[f32], index: usize, score: f32, limit: usize) -> usize {
    // Include the nearby decay without extending a proposal across a long passage.
    let mut end = index + 1;
    while end < (index + limit).min(scores.len()) && scores[end] >= score * 0.35 {
        end += 1;
    }
    end
}

fn add_passage(
    suggestions: &mut Vec<BanditSuggestion>,
    start_ms: usize,
    end_ms: usize,
    duration_ms: usize,
) -> bool {
    let end_ms = end_ms.min(duration_ms);
    if end_ms <= start_ms
        || suggestions
            .iter()
            .any(|other| other.start_ms < end_ms && other.end_ms > start_ms)
    {
        return false;
    }
    suggestions.push(BanditSuggestion { start_ms, end_ms });
    true
}

fn median<const N: usize>(values: impl Iterator<Item = f32>) -> f32 {
    let mut buffer = [0.; N];
    let mut count = 0;
    for (slot, value) in buffer.iter_mut().zip(values) {
        *slot = value;
        count += 1;
    }
    if count == 0 {
        return 0.;
    }
    *buffer[..count]
        .select_nth_unstable_by(count / 2, f32::total_cmp)
        .1
}

fn add_music_only_passages(
    frames: &[[Band; BANDS]],
    duration_ms: usize,
    suggestions: &mut Vec<BanditSuggestion>,
    mut likely_instrumental: impl FnMut(usize) -> Result<bool, hound::Error>,
) -> Result<(), hound::Error> {
    let limit = suggestions.len() + MAX_MUSIC_ONLY_SUGGESTIONS;
    let impact_limit = limit - 1;

    let mut scores = Vec::with_capacity(frames.len());
    let mut spectra = Vec::with_capacity(frames.len());
    for (index, frame) in frames.iter().enumerate() {
        // A cut can itself create a spike at the file boundary.
        if index < 6 || index + 6 >= frames.len() {
            scores.push(0.);
            spectra.push([0.; BANDS]);
            continue;
        }
        let previous = &frames[index.saturating_sub(42)..index.saturating_sub(12)];
        let later = &frames[(index + 12).min(frames.len())..(index + 42).min(frames.len())];
        let mut added = [0.; BANDS];
        let mut rise = [0.; BANDS];
        for (i, band) in frame.iter().enumerate() {
            // A burst must stand out from the music on either side. An effect
            // with comparable output in SFX is handled by the shared detector.
            let bed = median::<30>(previous.iter().map(|frame| frame[i].music))
                .max(median::<30>(later.iter().map(|frame| frame[i].music)));
            let excess = band.music - bed;
            let ratio = (band.music + 6e-8) / (bed + 6e-8);
            if band.music > 3. * band.sfx && excess > 3e-7 && ratio > 2.3 {
                added[i] = excess;
                rise[i] = ratio.log2();
            }
        }
        let band_count = rise.iter().filter(|&&value| value > 0.).count();
        let power = added.iter().sum::<f32>();
        rise.sort_unstable_by(f32::total_cmp);
        let contrast = rise[BANDS - 3..].iter().sum::<f32>() / 3.;
        let contrasted =
            (band_count >= 3 && contrast >= 1.6) || (band_count == 2 && contrast >= 2.);
        let score = if power >= 4e-6 && contrasted {
            (1. + power / 5e-6).log2() * contrast.min(5.)
        } else {
            0.
        };
        scores.push(score);
        spectra.push(added.map(|value| value / power.max(1e-14)));
    }

    let peaks = local_peaks(&scores, 4.);
    let mut isolated: Vec<_> = peaks
        .iter()
        .copied()
        .filter(|&(index, _)| !on_repeated_beat(index, &peaks, &spectra))
        .collect();
    sort_by_strength(&mut isolated);
    let mut instrumental = Vec::new();
    for (index, score) in isolated {
        let start_ms = (index * BLOCK_MS).saturating_sub(180);
        let end_ms = passage_end(&scores, index, score, 25) * BLOCK_MS + 280;
        let Some(range) = available_music_range(
            suggestions,
            start_ms..end_ms,
            index * BLOCK_MS,
            duration_ms,
            200,
        ) else {
            continue;
        };
        if likely_instrumental(index * BLOCK_MS)? {
            instrumental.push(range.start);
        }
        suggestions.push(BanditSuggestion {
            start_ms: range.start,
            end_ms: range.end,
        });
        if suggestions.len() >= impact_limit {
            break;
        }
    }
    for texture in [Texture::Low, Texture::Bright] {
        if suggestions.len() >= limit {
            break;
        }
        add_sustained_passage(frames, duration_ms, suggestions, texture);
    }
    // Keep the original ranking and overlap decisions. A veto should remove
    // a suggestion, not promote a weaker candidate or widen another range.
    suggestions.retain(|passage| !instrumental.contains(&passage.start_ms));
    Ok(())
}

fn on_repeated_beat(index: usize, peaks: &[(usize, f32)], spectra: &[[f32; BANDS]]) -> bool {
    let nearby = peaks.partition_point(|&(other, _)| other < index.saturating_sub(150));
    let mut similar = Vec::new();
    for &(other, _) in &peaks[nearby..] {
        if other > index + 150 {
            break;
        }
        let distance = spectra[index]
            .iter()
            .zip(spectra[other])
            .map(|(a, b)| (a - b).abs())
            .sum::<f32>();
        if distance <= 0.32 && (other == index || other.abs_diff(index) >= 12) {
            similar.push(other);
        }
    }
    // Discount a fingerprint that recurs on a regular beat. Two isolated
    // occurrences are still useful suggestions, e.g. two door slams.
    similar.windows(3).any(|trio| {
        let first = trio[1] - trio[0];
        let second = trio[2] - trio[1];
        trio.contains(&index)
            && (12..=75).contains(&first)
            && (12..=75).contains(&second)
            && first.abs_diff(second) <= 3
    })
}

enum Texture {
    Low,
    Bright,
}

fn add_sustained_passage(
    frames: &[[Band; BANDS]],
    duration_ms: usize,
    suggestions: &mut Vec<BanditSuggestion>,
    texture: Texture,
) {
    const BUCKET: usize = 10;
    const STEP_MS: usize = BUCKET * BLOCK_MS;
    // Compare swells and bright textures with surrounding beds on their own
    // timescales. A slow rise should not become part of its own background.
    let (bands, context_gap, context_end, power_floor, min_fraction) = match texture {
        Texture::Low => (0..3, 21, 48, 1.5e-4, 0.80),
        Texture::Bright => (2..5, 7, 18, 8e-6, 0.56),
    };
    let levels: Vec<_> = frames
        .chunks_exact(BUCKET)
        .map(|chunk| texture_levels(chunk, bands.clone()))
        .collect();
    let mut scores = vec![0.; levels.len()];
    for (index, score) in scores.iter_mut().enumerate().skip(context_gap + 3) {
        if index + context_gap + 3 >= levels.len() {
            break;
        }
        let bed = median::<30>(
            levels[index.saturating_sub(context_end)..index - context_gap]
                .iter()
                .map(|l| l.0),
        )
        .max(median::<30>(
            levels[index + context_gap + 1..(index + context_end + 1).min(levels.len())]
                .iter()
                .map(|l| l.0),
        ));
        let threshold = (3.2 * bed).max(power_floor);
        if !levels[index - 1..=index + 1]
            .iter()
            .all(|&(music, sfx, full)| {
                music >= threshold && music >= 16. * sfx && music >= min_fraction * full
            })
        {
            continue;
        }
        *score = (levels[index].0 / threshold).log2() + 1.;
    }

    let mut peaks = local_peaks(&scores, 1.2);
    sort_by_strength(&mut peaks);
    for (index, score) in peaks {
        let mut start = index;
        while start > index.saturating_sub(7) && scores[start - 1] >= 1. {
            start -= 1;
        }
        let end = passage_end(&scores, index, score, 8);
        if let Some(range) = available_music_range(
            suggestions,
            start * STEP_MS..end * STEP_MS,
            index * STEP_MS,
            duration_ms,
            2 * STEP_MS,
        ) {
            suggestions.push(BanditSuggestion {
                start_ms: range.start,
                end_ms: range.end,
            });
            return;
        }
    }
}

fn available_music_range(
    suggestions: &[BanditSuggestion],
    range: Range<usize>,
    peak_ms: usize,
    duration_ms: usize,
    minimum_ms: usize,
) -> Option<Range<usize>> {
    let mut start = range.start;
    let mut end = range.end.min(duration_ms);
    for other in suggestions.iter() {
        if other.end_ms <= peak_ms {
            start = start.max(other.end_ms);
        } else if other.start_ms > peak_ms {
            end = end.min(other.start_ms);
        } else {
            return None;
        }
    }
    (end.saturating_sub(start) >= minimum_ms).then_some(start..end)
}

fn texture_levels(frames: &[[Band; BANDS]], bands: Range<usize>) -> (f32, f32, f32) {
    let mut music = 0.;
    let mut sfx = 0.;
    let mut full = 0.;
    for frame in frames {
        for (index, band) in frame.iter().enumerate() {
            full += band.music;
            if bands.contains(&index) {
                music += band.music;
                sfx += band.sfx;
            }
        }
    }
    let count = frames.len() as f32;
    (music / count, sfx / count, full / count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use hound::{WavSpec, WavWriter};

    #[test]
    fn suggests_shared_and_music_only_impacts_but_ignores_correctly_routed_effect() {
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
        assert_eq!(hints.len(), 2, "{hints:?}");
        for (hint, time) in hints.iter().zip([550, 1450]) {
            assert!(
                hint.start_ms <= time && hint.end_ms >= time + 100,
                "{hints:?}"
            );
        }
        assert!(mismatched.is_err());
    }

    #[test]
    fn regular_percussion_does_not_displace_an_isolated_effect() {
        let mut frames = vec![[Band::default(); BANDS]; 260];
        for step in (25..=125).step_by(25) {
            frames[step] = [Band {
                music: 1e-3,
                ..Band::default()
            }; BANDS];
        }
        for band in &mut frames[205][..3] {
            band.music = 0.003;
        }
        let mut hints = Vec::new();
        add_music_only_passages(&frames, 5200, &mut hints, |_| Ok(false)).unwrap();
        assert_eq!(hints.len(), 1, "{hints:?}");
        assert!(hints[0].start_ms <= 4100 && hints[0].end_ms >= 4100);
    }

    #[test]
    fn rejecting_a_musical_attack_does_not_promote_a_weaker_candidate() {
        let mut frames = vec![[Band::default(); BANDS]; 260];
        for (index, power) in [(25, 4e-3), (75, 3e-3), (142, 2e-3), (205, 1e-3)] {
            frames[index] = [Band {
                music: power,
                ..Band::default()
            }; BANDS];
        }
        let mut hints = Vec::new();
        add_music_only_passages(&frames, 5200, &mut hints, |peak| Ok(peak == 500)).unwrap();
        assert_eq!(hints.len(), 2, "{hints:?}");
        for (hint, time) in hints.iter().zip([1500, 2840]) {
            assert!(hint.start_ms <= time && hint.end_ms >= time, "{hints:?}");
        }
    }

    #[test]
    fn finds_a_local_swell_in_music_without_a_matching_effect() {
        let mut frames = vec![
            [Band {
                music: 2e-5,
                ..Band::default()
            }; BANDS];
            800
        ];
        for frame in &mut frames[300..450] {
            for band in &mut frame[..3] {
                band.music = 1e-3;
            }
        }
        let mut hints = Vec::new();
        add_music_only_passages(&frames, 16000, &mut hints, |_| Ok(false)).unwrap();
        assert!(
            hints
                .iter()
                .any(|hint| hint.start_ms <= 7000 && hint.end_ms >= 7000),
            "{hints:?}"
        );
    }

    #[test]
    fn suggests_bright_texture_only_when_it_is_missing_from_sfx() {
        let mut frames = vec![[Band::default(); BANDS]; 500];
        for frame in &mut frames[196..251] {
            for band in &mut frame[2..] {
                band.music = 8e-6;
            }
        }
        let mut suggestions = Vec::new();
        add_music_only_passages(&frames, 10000, &mut suggestions, |_| Ok(false)).unwrap();
        assert!(
            suggestions
                .iter()
                .any(|hint| hint.start_ms <= 4400 && hint.end_ms >= 4400),
            "{suggestions:?}"
        );
        for frame in &mut frames {
            for band in frame {
                band.sfx = band.music;
            }
        }
        let mut suggestions = Vec::new();
        add_music_only_passages(&frames, 10000, &mut suggestions, |_| Ok(false)).unwrap();
        assert!(suggestions.is_empty(), "{suggestions:?}");
    }
}
