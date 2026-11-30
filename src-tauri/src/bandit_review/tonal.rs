use crate::pins::SAMPLE_RATE;
use hound::WavReader;
use rustfft::{num_complex::Complex32, Fft, FftPlanner};
use std::io::{Read, Seek};
use std::sync::Arc;

const DECIMATION: usize = 6;
const RATE: usize = SAMPLE_RATE as usize / DECIMATION;
const WINDOW: usize = 512;
const SIZE: usize = WINDOW * 2;
const FIRST_BIN: usize = 18; // 140 Hz at 8 kHz, with zero padding.
const LAST_BIN: usize = 422; // 3.3 kHz.

pub(super) struct TonalReview {
    forward: Arc<dyn Fft<f32>>,
    inverse: Arc<dyn Fft<f32>>,
    window: [f32; WINDOW],
    scratch: Vec<Complex32>,
}

impl TonalReview {
    pub fn new() -> Self {
        let mut planner = FftPlanner::new();
        let forward = planner.plan_fft_forward(SIZE);
        let inverse = planner.plan_fft_inverse(SIZE);
        let scratch = vec![
            Complex32::default();
            forward
                .get_inplace_scratch_len()
                .max(inverse.get_inplace_scratch_len())
        ];
        let window = std::array::from_fn(|i| {
            0.5 - 0.5 * (std::f32::consts::TAU * i as f32 / (WINDOW - 1) as f32).cos()
        });
        Self {
            forward,
            inverse,
            window,
            scratch,
        }
    }

    pub fn likely_instrumental(
        &mut self,
        reader: &mut WavReader<impl Read + Seek>,
        peak_ms: usize,
    ) -> Result<bool, hound::Error> {
        let frames_per_ms = SAMPLE_RATE as usize / 1000;
        let start_ms = peak_ms.saturating_sub(320);
        let start = start_ms * frames_per_ms;
        let end = ((peak_ms + 410) * frames_per_ms).min(reader.duration() as usize);
        if start >= end {
            return Ok(false);
        }
        reader.seek(start as u32)?;
        let mut signal = Vec::with_capacity((end - start) / DECIMATION);
        let mut samples = reader.samples::<f32>();
        for _ in 0..(end - start) / DECIMATION {
            let mut average = [0.; 2];
            for _ in 0..DECIMATION {
                for value in &mut average {
                    *value += samples.next().ok_or(hound::Error::IoError(
                        std::io::ErrorKind::UnexpectedEof.into(),
                    ))??;
                }
            }
            signal.push(average);
        }

        let mut at_attack = Vec::new();
        let mut in_context = Vec::new();
        let mut periodicity = Vec::new();
        let peak = (peak_ms - start_ms) * RATE / 1000;
        for (index, frame) in signal.windows(WINDOW).step_by(RATE / 50).enumerate() {
            let (concentration, repetition) = self.measure(frame);
            let center = index * (RATE / 50) + WINDOW / 2;
            if center.abs_diff(peak) < RATE * 115 / 1000 {
                at_attack.push(concentration);
                periodicity.push(repetition);
            } else {
                in_context.push(concentration);
            }
        }
        if at_attack.len() < 5 || in_context.len() < 6 {
            return Ok(false);
        }
        // A broad attack on top of a tonal bed still gets through. Very
        // periodic signals are ambiguous (a siren or a motor also repeats),
        // so veto only rich tonal spectra sustained across the context.
        Ok(median(&mut at_attack) >= 0.70
            && median(&mut in_context) >= 0.72
            && median(&mut periodicity) < 0.78)
    }

    fn measure(&mut self, frame: &[[f32; 2]]) -> (f32, f32) {
        let mut bins = [Complex32::default(); SIZE];
        let mut powers = [0.; LAST_BIN + 1];
        // Use the sum of channel powers so stereo phase cannot hide a tone.
        for channel in 0..2 {
            bins.fill(Complex32::default());
            for ((bin, sample), weight) in bins.iter_mut().zip(frame).zip(&self.window) {
                bin.re = sample[channel] * weight;
            }
            self.forward
                .process_with_scratch(&mut bins, &mut self.scratch);
            for (power, bin) in powers.iter_mut().zip(&bins).skip(FIRST_BIN) {
                *power += bin.norm_sqr();
            }
        }
        let total: f32 = powers.iter().sum();
        if total <= 1e-10 {
            return (0., 0.);
        }
        let concentration = concentrated_power(&powers) / total;
        bins.fill(Complex32::default());
        for (index, power) in powers.into_iter().enumerate().skip(FIRST_BIN) {
            bins[index].re = power;
            bins[SIZE - index].re = power;
        }
        self.inverse
            .process_with_scratch(&mut bins, &mut self.scratch);
        let repetition = bins[3..100]
            .windows(3)
            .filter(|window| window[1].re > window[0].re && window[1].re >= window[2].re)
            .map(|window| window[1].re)
            .fold(0., f32::max)
            / bins[0].re;
        (concentration, repetition)
    }
}

fn concentrated_power(powers: &[f32]) -> f32 {
    let mut peaks: Vec<_> = (FIRST_BIN + 1..LAST_BIN)
        .filter(|&i| powers[i] > powers[i - 1] && powers[i] >= powers[i + 1])
        .collect();
    peaks.sort_unstable_by(|&a, &b| powers[b].total_cmp(&powers[a]));
    let mut selected = [0usize; 6];
    let mut count = 0;
    let mut concentration = 0.;
    for index in peaks {
        if selected[..count]
            .iter()
            .any(|&other| other.abs_diff(index) < 8)
        {
            continue;
        }
        concentration += powers[(index - 3).max(FIRST_BIN)..=(index + 3).min(LAST_BIN)]
            .iter()
            .sum::<f32>();
        selected[count] = index;
        count += 1;
        if count == selected.len() {
            break;
        }
    }
    concentration
}

fn median(values: &mut [f32]) -> f32 {
    *values
        .select_nth_unstable_by(values.len() / 2, f32::total_cmp)
        .1
}

#[cfg(test)]
mod tests {
    use super::*;
    use hound::{SampleFormat, WavSpec, WavWriter};
    use std::io::Cursor;

    fn classify(mut sample: impl FnMut(f32) -> f32) -> bool {
        let mut bytes = Cursor::new(Vec::new());
        let mut writer = WavWriter::new(
            &mut bytes,
            WavSpec {
                channels: 2,
                sample_rate: SAMPLE_RATE,
                bits_per_sample: 32,
                sample_format: SampleFormat::Float,
            },
        )
        .unwrap();
        for frame in 0..SAMPLE_RATE * 2 {
            let t = frame as f32 / SAMPLE_RATE as f32;
            let value = sample(t);
            writer.write_sample(value).unwrap();
            writer.write_sample(-value).unwrap();
        }
        writer.finalize().unwrap();
        bytes.set_position(0);
        TonalReview::new()
            .likely_instrumental(&mut WavReader::new(bytes).unwrap(), 800)
            .unwrap()
    }

    fn sine(frequency: f32, t: f32) -> f32 {
        (std::f32::consts::TAU * frequency * t).sin()
    }

    #[test]
    fn rejects_a_tonal_attack_in_a_chord_but_keeps_noise_and_periodic_effects() {
        let chord = |t| {
            [191.3, 247.9, 458.2, 811.]
                .iter()
                .map(|&f| sine(f, t))
                .sum::<f32>()
        };
        assert!(classify(|t| chord(t)
            * if (0.73..0.88).contains(&t) {
                0.12
            } else {
                0.03
            }));

        let mut seed = 126433u32;
        assert!(!classify(|t| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let noise = seed as f32 / u32::MAX as f32 - 0.5;
            chord(t) * 0.01
                + if (0.65..0.95).contains(&t) {
                    noise * 0.6
                } else {
                    0.
                }
        }));
        assert!(!classify(
            |t| sine(900., t) * if (0.72..0.9).contains(&t) { 0.6 } else { 0.15 }
        ));
    }
}
