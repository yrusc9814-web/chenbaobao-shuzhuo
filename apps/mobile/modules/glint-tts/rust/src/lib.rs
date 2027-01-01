//! Pure-Rust Mandarin Chinese (`zh-l1-1`) TTS inference kernel with C and JNI FFI.
pub mod engine;
pub mod ffi;
pub mod frontend;
pub mod jni_bridge;
pub mod pcm;

pub use engine::{
    EngineError, ErrorCode, MandarinEngine, SentencePcmOutput, SplitSentence, TimingSpan,
    frame_to_ms,
};
pub use ffi::{
    GlintTtsHandle, glint_tts_create_from_bytes, glint_tts_create_from_paths, glint_tts_destroy,
    glint_tts_free_buffer, glint_tts_free_string, glint_tts_sample_rate,
    glint_tts_split_sentences_json, glint_tts_synthesize_pcm16,
};
