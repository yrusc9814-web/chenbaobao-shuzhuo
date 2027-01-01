//! Pure-Mandarin (`zh-l1-1`) inference engine: loads the TTS GGUF (and optional
//! `mili-yomi-zh` GGUF) from memory or files, runs the `zh_frontend` text pipeline,
//! synthesizes PCM16 audio with the `chibi-tts` model, and aligns frame-accurate
//! UTF-16 timing spans.
use std::alloc::{Layout, alloc, dealloc};
use std::fs;
use std::mem::ManuallyDrop;
use std::path::Path;
use std::ptr::NonNull;

use chibi_tts::model::{Model as TtsModel, Options as TtsOptions};
use serde::{Deserialize, Serialize};

use crate::frontend::{Frontend, ModelInput};
use crate::pcm::{PEAK_LIMIT, limit_peak, quantize_pcm16};

/// 32-byte aligned heap buffer that owns the GGUF bytes the model borrows with `'static`
/// slices. The buffer never moves or reallocates after construction; `Drop` frees it.
struct AlignedBytes {
    ptr: NonNull<u8>,
    len: usize,
    layout: Layout,
}

// SAFETY: the heap allocation is exclusively owned and immutable after construction.
unsafe impl Send for AlignedBytes {}
// SAFETY: shared references only allow immutable reads of the backing buffer.
unsafe impl Sync for AlignedBytes {}

impl AlignedBytes {
    const ALIGN: usize = 32;

    fn from_file(path: &Path) -> Result<Self, EngineError> {
        let data = fs::read(path)
            .map_err(|e| EngineError::io(format!("failed to read {}: {e}", path.display())))?;
        Self::from_slice(&data)
    }

    fn from_slice(data: &[u8]) -> Result<Self, EngineError> {
        let alloc_size = data.len().max(1);
        let layout = Layout::from_size_align(alloc_size, Self::ALIGN)
            .map_err(|e| EngineError::io(format!("invalid allocation layout: {e}")))?;
        // SAFETY: `layout` has non-zero size (alloc_size >= 1); null is checked below.
        let raw = unsafe { alloc(layout) };
        let ptr = NonNull::new(raw)
            .ok_or_else(|| EngineError::io(format!("out of memory allocating {alloc_size} bytes")))?;
        if !data.is_empty() {
            // SAFETY: `ptr` points to `alloc_size >= data.len()` writable bytes and does not
            // overlap `data`.
            unsafe {
                std::ptr::copy_nonoverlapping(data.as_ptr(), ptr.as_ptr(), data.len());
            }
        }
        Ok(Self {
            ptr,
            len: data.len(),
            layout,
        })
    }

    /// Borrow the buffer with a `'static` lifetime.
    ///
    /// # Safety
    /// The returned slice must not outlive `self`, and the caller must guarantee that any
    /// model borrowing it is dropped before `self` (see `MandarinEngine::drop`).
    unsafe fn as_static_slice(&self) -> &'static [u8] {
        // SAFETY: `ptr` owns `len` initialized bytes allocated with `Self::ALIGN` alignment.
        unsafe { std::slice::from_raw_parts(self.ptr.as_ptr(), self.len) }
    }
}

impl Drop for AlignedBytes {
    fn drop(&mut self) {
        // SAFETY: `self.ptr` and `self.layout` are exactly what was passed to `alloc`.
        unsafe {
            dealloc(self.ptr.as_ptr(), self.layout);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum ErrorCode {
    InvalidArg = 1,
    Io = 2,
    Synthesis = 3,
    Unsupported = 4,
    EmptySentence = 100,
}

#[derive(Clone, Debug)]
pub struct EngineError {
    pub code: ErrorCode,
    pub message: String,
}

impl EngineError {
    pub fn invalid_arg(message: impl Into<String>) -> Self {
        Self {
            code: ErrorCode::InvalidArg,
            message: message.into(),
        }
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self {
            code: ErrorCode::Io,
            message: message.into(),
        }
    }

    pub fn synthesis(message: impl Into<String>) -> Self {
        Self {
            code: ErrorCode::Synthesis,
            message: message.into(),
        }
    }

    pub fn empty_sentence(message: impl Into<String>) -> Self {
        Self {
            code: ErrorCode::EmptySentence,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for EngineError {}

/// Frame-accurate timestamp mapped back to UTF-16 code-unit offsets in the original sentence.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimingSpan {
    pub utf16_start: u32,
    pub utf16_end: u32,
    pub start_ms: u32,
    pub end_ms: u32,
    pub text: String,
}

/// Sentence slice with UTF-16 offsets into the paragraph passed to `split_sentences`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SplitSentence {
    pub text: String,
    pub utf16_start: u32,
    pub utf16_end: u32,
}

/// PCM16 output of one synthesized sentence.
#[derive(Clone, Debug)]
pub struct SentencePcmOutput {
    pub pcm16: Vec<i16>,
    pub sample_rate: u32,
    pub duration_ms: u32,
    pub timings: Vec<TimingSpan>,
}

/// Exact integer conversion from a global cumulative frame index to milliseconds
/// (rounded to nearest ms), matching the reference engine.
pub fn frame_to_ms(frame: usize, hop: usize, sample_rate: u32) -> u32 {
    if sample_rate == 0 {
        return 0;
    }
    let sr = sample_rate as u64;
    (((frame as u64) * (hop as u64) * 1000 + (sr / 2)) / sr) as u32
}

/// Pure-Mandarin (`zh-l1-1`) TTS engine. `Send + Sync`; owns the aligned GGUF bytes that the
/// model's `'static` weight slices borrow, and drops the model strictly before the bytes.
pub struct MandarinEngine {
    tts: ManuallyDrop<TtsModel<'static>>,
    frontend: Frontend,
    zh: zh_frontend::ZhFrontend,
    mili_yomi_zh: Option<zh_frontend::MiliYomiZh>,
    tts_bytes: ManuallyDrop<AlignedBytes>,
}

impl Drop for MandarinEngine {
    fn drop(&mut self) {
        // SAFETY: `tts` borrows `tts_bytes`; dropping `tts` first guarantees no dangling
        // references when `tts_bytes` is freed (and when the remaining fields are dropped).
        unsafe {
            ManuallyDrop::drop(&mut self.tts);
            ManuallyDrop::drop(&mut self.tts_bytes);
        }
    }
}

const _: () = {
    const fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<MandarinEngine>();
};

impl MandarinEngine {
    /// Create an engine from in-memory GGUF bytes.
    ///
    /// `tts_bytes` must be a `chibi-tts` GGUF whose `input.layout` is `zh-l1-1`; `yomi_bytes`,
    /// when `Some` and non-empty, is a `mili-yomi-zh` GGUF enabling neural polyphone yomi.
    /// `MiliYomiZh::from_bytes` copies its input into its own aligned storage, so no extra
    /// keepalive buffer is needed for the yomi model.
    pub fn from_bytes(tts_bytes: &[u8], yomi_bytes: Option<&[u8]>) -> Result<Self, EngineError> {
        let storage = AlignedBytes::from_slice(tts_bytes)?;
        let yomi = match yomi_bytes {
            Some(bytes) if !bytes.is_empty() => {
                Some(zh_frontend::MiliYomiZh::from_bytes(bytes).map_err(|e| {
                    EngineError::io(format!("failed to load mili-yomi-zh model: {e}"))
                })?)
            }
            _ => None,
        };
        Self::from_storage(storage, yomi)
    }

    /// Create an engine from GGUF file paths on disk.
    pub fn from_paths(tts_path: &Path, yomi_path: Option<&Path>) -> Result<Self, EngineError> {
        let storage = AlignedBytes::from_file(tts_path)?;
        let yomi = match yomi_path {
            Some(path) => Some(zh_frontend::MiliYomiZh::from_file(path).map_err(|e| {
                EngineError::io(format!(
                    "failed to load mili-yomi-zh model {}: {e}",
                    path.display()
                ))
            })?),
            None => None,
        };
        Self::from_storage(storage, yomi)
    }

    fn from_storage(
        storage: AlignedBytes,
        mili_yomi_zh: Option<zh_frontend::MiliYomiZh>,
    ) -> Result<Self, EngineError> {
        // SAFETY: `storage` is moved into `Self::tts_bytes` on success and dropped after
        // `Self::tts` in `Drop`; on any error path below the `TtsModel` local is dropped before
        // `storage` (reverse declaration order), so the slice never dangles.
        let slice = unsafe { storage.as_static_slice() };
        let gguf = chibi_core::gguf::read(slice)
            .map_err(|e| EngineError::io(format!("invalid TTS GGUF: {e}")))?;
        let tts = TtsModel::new(&gguf)
            .map_err(|e| EngineError::io(format!("failed to load TTS model: {e}")))?;

        if tts.config.input_layout != "zh-l1-1" {
            return Err(EngineError::invalid_arg(format!(
                "expected zh-l1-1 model for Mandarin synthesis, got '{}'",
                tts.config.input_layout
            )));
        }

        let frontend = Frontend::for_layout(
            &tts.config.symbols,
            &tts.config.input_layout,
            &tts.config.input_devoice,
        )
        .map_err(EngineError::io)?;

        Ok(Self {
            tts: ManuallyDrop::new(tts),
            frontend,
            zh: zh_frontend::ZhFrontend::new(),
            mili_yomi_zh,
            tts_bytes: ManuallyDrop::new(storage),
        })
    }

    pub fn sample_rate(&self) -> u32 {
        self.tts.config.sample_rate.round() as u32
    }

    pub fn voices_csv(&self) -> String {
        self.tts.config.voices.join(",")
    }

    pub fn has_yomi(&self) -> bool {
        self.mili_yomi_zh.is_some()
    }

    /// Split a Mandarin paragraph into sentence slices with UTF-16 offsets relative to
    /// `paragraph`. `max_chars == 0` means no length limit (see `zh_frontend::splitter`).
    pub fn split_sentences(paragraph: &str, max_chars: usize) -> Vec<SplitSentence> {
        zh_frontend::splitter::split_sentences_with_spans(paragraph, max_chars)
            .into_iter()
            .map(|slice| SplitSentence {
                text: slice.text,
                utf16_start: u32::try_from(slice.span.utf16_start).unwrap_or(u32::MAX),
                utf16_end: u32::try_from(slice.span.utf16_end).unwrap_or(u32::MAX),
            })
            .collect()
    }

    /// Synthesize one sentence into mono PCM16 samples (no WAV header) with timings.
    ///
    /// Pure punctuation / whitespace / otherwise unpronounceable input fails with
    /// [`ErrorCode::EmptySentence`] instead of returning empty audio.
    pub fn synthesize_sentence_pcm16(
        &self,
        sentence: &str,
        voice: Option<&str>,
        speed: f32,
        seed: u32,
    ) -> Result<SentencePcmOutput, EngineError> {
        let options = self.resolve_options(voice, speed, seed)?;

        let mut utterances: Vec<(ModelInput, Vec<Option<zh_frontend::TextSpan>>)> = Vec::new();
        for slice in self.zh.split_sentences_with_spans(sentence, 60) {
            self.collect_mandarin_utterances(&slice, &mut utterances)?;
        }
        if utterances.is_empty() {
            return Err(EngineError::empty_sentence(
                "input contains no speakable Mandarin text",
            ));
        }

        let sample_rate = self.sample_rate();
        let hop = self.tts.config.hop;
        let mut audio: Vec<f32> = Vec::new();
        let mut global_frame_offset: usize = 0;
        let mut alignments: Vec<(Vec<Option<zh_frontend::TextSpan>>, Vec<usize>)> =
            Vec::with_capacity(utterances.len());

        for (input, symbol_spans) in utterances {
            let out = self
                .tts
                .synthesize::<String>(&input.ids, &input.stress, &options, None, None, Ok)
                .map_err(EngineError::synthesis)?;
            if out.audio.iter().any(|s| !s.is_finite()) {
                return Err(EngineError::synthesis(
                    "synthesized audio contained a non-finite sample",
                ));
            }
            audio.extend_from_slice(&out.audio);
            global_frame_offset += out.durations.iter().sum::<usize>();
            alignments.push((symbol_spans, out.durations));
        }

        let duration_ms = frame_to_ms(global_frame_offset, hop, sample_rate);
        let pairs: Vec<(&[Option<zh_frontend::TextSpan>], &[usize])> = alignments
            .iter()
            .map(|(spans, durs)| (spans.as_slice(), durs.as_slice()))
            .collect();
        let timed_segments =
            zh_frontend::align_sentence_durations(sentence, &pairs, sample_rate, hop)
                .map_err(EngineError::synthesis)?;

        let mut timings: Vec<TimingSpan> = Vec::with_capacity(timed_segments.len());
        for seg in timed_segments {
            let utf16_start = u32::try_from(seg.utf16_start)
                .map_err(|_| EngineError::synthesis("UTF-16 start offset exceeds u32::MAX"))?;
            let utf16_end = u32::try_from(seg.utf16_end)
                .map_err(|_| EngineError::synthesis("UTF-16 end offset exceeds u32::MAX"))?;
            // Clamp into `0..=duration_ms` and keep spans monotonic and non-overlapping.
            let mut start_ms = seg.start_ms.min(duration_ms);
            if let Some(prev) = timings.last() {
                start_ms = start_ms.max(prev.end_ms);
            }
            let end_ms = seg.end_ms.min(duration_ms).max(start_ms);
            timings.push(TimingSpan {
                utf16_start,
                utf16_end,
                start_ms,
                end_ms,
                text: seg.text,
            });
        }

        limit_peak(&mut audio, PEAK_LIMIT);
        let pcm16 = quantize_pcm16(&audio);

        Ok(SentencePcmOutput {
            pcm16,
            sample_rate,
            duration_ms,
            timings,
        })
    }

    fn resolve_options(
        &self,
        voice: Option<&str>,
        speed: f32,
        seed: u32,
    ) -> Result<TtsOptions, EngineError> {
        if !speed.is_finite() || !(0.25..=4.0).contains(&speed) {
            return Err(EngineError::invalid_arg(format!(
                "speed {speed} must be finite and between 0.25 and 4.0"
            )));
        }

        let voice = match voice.map(str::trim).filter(|v| !v.is_empty()) {
            None => 0,
            Some(name) => self
                .tts
                .config
                .voices
                .iter()
                .position(|v| v == name)
                .ok_or_else(|| {
                    EngineError::invalid_arg(format!(
                        "no voice '{name}'; available voices: {}",
                        self.voices_csv()
                    ))
                })?,
        };

        Ok(TtsOptions {
            voice,
            speed,
            pitch_shift: 0.0,
            pitch_range: 1.0,
            seed,
        })
    }

    fn collect_mandarin_utterances(
        &self,
        slice: &zh_frontend::splitter::SentenceSlice,
        out: &mut Vec<(ModelInput, Vec<Option<zh_frontend::TextSpan>>)>,
    ) -> Result<(), EngineError> {
        let mut fo = match &self.mili_yomi_zh {
            Some(yomi) => self.zh.to_zh_l1_with_spans_and_neural(&slice.text, yomi),
            None => self.zh.to_zh_l1_with_spans(&slice.text),
        };
        if fo.symbols.is_empty() {
            return Ok(());
        }

        let token_limit = self.tts.config.max_tokens.saturating_sub(12);
        if fo.symbols.len() > token_limit {
            let Some((left, right)) = split_sentence_slice_in_half(slice) else {
                return Err(EngineError::synthesis(format!(
                    "Mandarin utterance exceeds max_tokens ({}) and cannot be split: {}",
                    self.tts.config.max_tokens, slice.text
                )));
            };
            self.collect_mandarin_utterances(&left, out)?;
            self.collect_mandarin_utterances(&right, out)?;
            return Ok(());
        }

        fo.offset_spans(slice.span.char_start, slice.span.utf16_start);
        span_whole_words(&fo.symbols, &mut fo.symbol_spans);
        let Some(input) = self
            .frontend
            .from_layer1(&fo.symbols, &fo.tones, self.tts.config.pitch_values)
            .map_err(EngineError::synthesis)?
        else {
            return Ok(());
        };
        out.push((input, fo.symbol_spans));
        Ok(())
    }
}

/// Gives every symbol of a word the word's whole span so Mandarin is timed word by word.
/// The frontend's `#1` / `#2` breaks and its punctuation stand between the words.
fn span_whole_words(symbols: &[String], spans: &mut [Option<zh_frontend::TextSpan>]) {
    let is_word = |i: usize, spans: &[Option<zh_frontend::TextSpan>]| {
        spans[i].is_some() && !matches!(symbols[i].as_str(), "," | "." | "?" | "!" | "—" | "…")
    };
    let mut start = 0;
    while start < spans.len() {
        let mut end = start;
        while end < spans.len() && is_word(end, spans) {
            end += 1;
        }
        if let Some(word) = spans[start..end]
            .iter()
            .flatten()
            .copied()
            .reduce(zh_frontend::TextSpan::merge)
        {
            spans[start..end].fill(Some(word));
        }
        start = end + 1;
    }
}

/// Split an overlong `SentenceSlice` into two trimmed halves, preserving char / UTF-16 offsets.
fn split_sentence_slice_in_half(
    slice: &zh_frontend::splitter::SentenceSlice,
) -> Option<(
    zh_frontend::splitter::SentenceSlice,
    zh_frontend::splitter::SentenceSlice,
)> {
    let chars: Vec<char> = slice.text.chars().collect();
    if chars.len() < 2 {
        return None;
    }

    let mut utf16_prefix = Vec::with_capacity(chars.len() + 1);
    let mut u16_acc = slice.span.utf16_start;
    utf16_prefix.push(u16_acc);
    for &ch in &chars {
        u16_acc += ch.len_utf16();
        utf16_prefix.push(u16_acc);
    }

    let make_sub = |start: usize, end: usize| -> Option<zh_frontend::splitter::SentenceSlice> {
        let mut s = start;
        let mut e = end;
        while s < e && chars[s].is_whitespace() {
            s += 1;
        }
        while e > s && chars[e - 1].is_whitespace() {
            e -= 1;
        }
        if s == e {
            return None;
        }
        Some(zh_frontend::splitter::SentenceSlice {
            text: chars[s..e].iter().collect(),
            span: zh_frontend::TextSpan {
                char_start: slice.span.char_start + s,
                char_end: slice.span.char_start + e,
                utf16_start: utf16_prefix[s],
                utf16_end: utf16_prefix[e],
            },
        })
    };

    let mid = chars.len() / 2;
    let left = make_sub(0, mid)?;
    let right = make_sub(mid, chars.len())?;
    Some((left, right))
}
