//! PCM helpers ported from the reference `wav.rs` (peak limiting and float-to-i16 quantization).

/// Maximum absolute sample level kept by the synthesizer (ported from `wav.rs::PEAK_LIMIT`).
pub const PEAK_LIMIT: f32 = 0.99;

/// Scale `samples` down proportionally when their absolute peak exceeds `limit`.
///
/// Empty slices, all-zero slices, non-positive / non-finite limits, and non-finite samples are
/// handled without panicking; callers validate non-finite samples before calling this.
pub fn limit_peak(samples: &mut [f32], limit: f32) {
    if samples.is_empty() || !limit.is_finite() || limit <= 0.0 {
        return;
    }
    let mut loudest = 0.0f32;
    for &sample in samples.iter() {
        let abs = sample.abs();
        if abs.is_finite() && abs > loudest {
            loudest = abs;
        }
    }
    if loudest > limit {
        let scale = limit / loudest;
        for sample in samples.iter_mut() {
            *sample *= scale;
        }
    }
}

/// Quantize float samples to signed 16-bit PCM using the reference `wav.rs` formula:
/// clamp to `[-1.0, 1.0]`, multiply by `32767.0`, round, then cast.
pub fn quantize_pcm16(samples: &[f32]) -> Vec<i16> {
    samples
        .iter()
        .map(|&sample| {
            let clamped = sample.clamp(-1.0, 1.0);
            (clamped * 32767.0).round() as i16
        })
        .collect()
}
