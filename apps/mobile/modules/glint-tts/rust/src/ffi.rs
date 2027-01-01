//! C ABI for the pure-Rust Mandarin (`zh-l1-1`) TTS inference kernel.
//!
//! Every exported function catches unwinds (`catch_unwind`) so a Rust panic never crosses the
//! FFI boundary. Failures record a message in the thread-local [`LAST_ERROR`] slot.
use std::cell::RefCell;
use std::ffi::{CStr, CString, c_char};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::ptr;

use serde::Serialize;

use crate::engine::{EngineError, MandarinEngine};

/// Opaque handle wrapping a [`MandarinEngine`].
pub struct GlintTtsHandle {
    pub(crate) engine: MandarinEngine,
}

thread_local! {
    static LAST_ERROR: RefCell<String> = const { RefCell::new(String::new()) };
}

/// Record a failure message for the current thread (used by both the C ABI and the JNI bridge).
pub(crate) fn set_last_error(message: &str) {
    LAST_ERROR.with(|slot| *slot.borrow_mut() = message.to_owned());
}

/// Take and clear the last failure message of the current thread.
pub(crate) fn take_last_error() -> String {
    LAST_ERROR.with(|slot| std::mem::take(&mut *slot.borrow_mut()))
}

/// Human-readable `Code: message` form shared by the C and JNI error slots.
pub(crate) fn engine_error_message(err: &EngineError) -> String {
    format!("{:?}: {}", err.code, err.message)
}

/// JSON row for `glint_tts_split_sentences_json` / JNI `nativeSplitSentences`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SplitSentenceJson<'a> {
    pub(crate) text: &'a str,
    pub(crate) utf16_start: u32,
    pub(crate) utf16_end: u32,
}

fn sanitize_cstring(msg: &str) -> CString {
    let clean = msg.replace('\0', " ");
    CString::new(clean).unwrap_or_else(|_| CString::new("error").unwrap())
}

/// # Safety
/// `ptr` must be null or a valid NUL-terminated C string that stays valid for the call.
unsafe fn read_required_str<'a>(ptr: *const c_char, name: &str) -> Result<&'a str, EngineError> {
    if ptr.is_null() {
        return Err(EngineError::invalid_arg(format!("{name} must not be null")));
    }
    // SAFETY: checked non-null; caller guarantees a valid NUL-terminated string.
    unsafe { CStr::from_ptr(ptr) }
        .to_str()
        .map_err(|_| EngineError::invalid_arg(format!("{name} must be valid UTF-8")))
}

/// # Safety
/// `ptr` must be null or a valid NUL-terminated C string that stays valid for the call.
unsafe fn read_optional_str<'a>(
    ptr: *const c_char,
    name: &str,
) -> Result<Option<&'a str>, EngineError> {
    if ptr.is_null() {
        return Ok(None);
    }
    // SAFETY: checked non-null; caller guarantees a valid NUL-terminated string.
    let s = unsafe { CStr::from_ptr(ptr) }
        .to_str()
        .map_err(|_| EngineError::invalid_arg(format!("{name} must be valid UTF-8")))?;
    if s.is_empty() { Ok(None) } else { Ok(Some(s)) }
}

/// Create an engine from in-memory GGUF bytes.
///
/// `tts_bytes` / `tts_len` must describe the `zh-l1-1` TTS model GGUF. `yomi_bytes` may be
/// null (or `yomi_len == 0`) to disable the `mili-yomi-zh` neural polyphone model.
/// Returns null on failure and records the reason in the thread-local last error.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn glint_tts_create_from_bytes(
    tts_bytes: *const u8,
    tts_len: usize,
    yomi_bytes: *const u8,
    yomi_len: usize,
) -> *mut GlintTtsHandle {
    let result = catch_unwind(AssertUnwindSafe(
        || -> Result<*mut GlintTtsHandle, EngineError> {
            if tts_bytes.is_null() || tts_len == 0 {
                return Err(EngineError::invalid_arg(
                    "tts_bytes must not be null and tts_len must be > 0",
                ));
            }
            // SAFETY: caller guarantees `tts_bytes` points to `tts_len` readable bytes for
            // the duration of this call; `from_bytes` copies them into aligned storage.
            let tts_slice = unsafe { std::slice::from_raw_parts(tts_bytes, tts_len) };
            let yomi_slice: Option<&[u8]> = if yomi_bytes.is_null() || yomi_len == 0 {
                None
            } else {
                // SAFETY: caller guarantees `yomi_bytes` points to `yomi_len` readable bytes.
                Some(unsafe { std::slice::from_raw_parts(yomi_bytes, yomi_len) })
            };
            let engine = MandarinEngine::from_bytes(tts_slice, yomi_slice)?;
            Ok(Box::into_raw(Box::new(GlintTtsHandle { engine })))
        },
    ));

    match result {
        Ok(Ok(handle)) => handle,
        Ok(Err(err)) => {
            set_last_error(&engine_error_message(&err));
            ptr::null_mut()
        }
        Err(_) => {
            set_last_error("internal panic in glint_tts_create_from_bytes");
            ptr::null_mut()
        }
    }
}

/// Create an engine from GGUF file paths. `yomi_path` may be null or empty.
/// Returns null on failure and records the reason in the thread-local last error.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn glint_tts_create_from_paths(
    tts_path: *const c_char,
    yomi_path: *const c_char,
) -> *mut GlintTtsHandle {
    let result = catch_unwind(AssertUnwindSafe(
        || -> Result<*mut GlintTtsHandle, EngineError> {
            // SAFETY: caller guarantees valid NUL-terminated strings (or null).
            let tts = unsafe { read_required_str(tts_path, "tts_path") }?;
            // SAFETY: caller guarantees a valid NUL-terminated string (or null).
            let yomi = unsafe { read_optional_str(yomi_path, "yomi_path") }?;
            let engine = MandarinEngine::from_paths(Path::new(tts), yomi.map(Path::new))?;
            Ok(Box::into_raw(Box::new(GlintTtsHandle { engine })))
        },
    ));

    match result {
        Ok(Ok(handle)) => handle,
        Ok(Err(err)) => {
            set_last_error(&engine_error_message(&err));
            ptr::null_mut()
        }
        Err(_) => {
            set_last_error("internal panic in glint_tts_create_from_paths");
            ptr::null_mut()
        }
    }
}

/// Destroy a handle created by `glint_tts_create_from_bytes` or `glint_tts_create_from_paths`.
/// Null-safe.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn glint_tts_destroy(handle: *mut GlintTtsHandle) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if !handle.is_null() {
            // SAFETY: `handle` came from `Box::into_raw` in a create function and is dropped once.
            unsafe {
                drop(Box::from_raw(handle));
            }
        }
    }));
}

/// Model sample rate in Hz, or 0 when `handle` is null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn glint_tts_sample_rate(handle: *const GlintTtsHandle) -> u32 {
    let result = catch_unwind(AssertUnwindSafe(|| -> u32 {
        if handle.is_null() {
            return 0;
        }
        // SAFETY: caller passes a live handle or null.
        let handle_ref = unsafe { &*handle };
        handle_ref.engine.sample_rate()
    }));
    match result {
        Ok(rate) => rate,
        Err(_) => {
            set_last_error("internal panic in glint_tts_sample_rate");
            0
        }
    }
}

/// Split a Mandarin paragraph into sentence slices.
///
/// Returns a newly allocated C string holding a JSON array
/// `[{"text":"...","utf16Start":0,"utf16End":5}]`; free it with `glint_tts_free_string`.
/// When `out_len` is non-null it receives the JSON byte length (excluding the NUL terminator).
/// Returns null on failure and records the reason in the thread-local last error.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn glint_tts_split_sentences_json(
    handle: *const GlintTtsHandle,
    text: *const c_char,
    max_chars: usize,
    out_len: *mut usize,
) -> *mut c_char {
    if !out_len.is_null() {
        // SAFETY: caller passes a valid writable `usize` pointer (checked non-null).
        unsafe {
            *out_len = 0;
        }
    }

    let result = catch_unwind(AssertUnwindSafe(|| -> Result<*mut c_char, EngineError> {
        if handle.is_null() {
            return Err(EngineError::invalid_arg("handle must not be null"));
        }
        // SAFETY: caller guarantees a valid NUL-terminated UTF-8 C string (or null).
        let text = unsafe { read_required_str(text, "text") }?;
        let sentences = MandarinEngine::split_sentences(text, max_chars);
        let payload: Vec<SplitSentenceJson<'_>> = sentences
            .iter()
            .map(|s| SplitSentenceJson {
                text: &s.text,
                utf16_start: s.utf16_start,
                utf16_end: s.utf16_end,
            })
            .collect();
        let json = serde_json::to_string(&payload).map_err(|e| {
            EngineError::synthesis(format!("failed to serialize sentences JSON: {e}"))
        })?;
        let cstr = sanitize_cstring(&json);
        let len = cstr.as_bytes().len();
        let raw = cstr.into_raw();
        if !out_len.is_null() {
            // SAFETY: `out_len` is non-null and points to a writable `usize`.
            unsafe {
                *out_len = len;
            }
        }
        Ok(raw)
    }));

    match result {
        Ok(Ok(ptr)) => ptr,
        Ok(Err(err)) => {
            set_last_error(&engine_error_message(&err));
            ptr::null_mut()
        }
        Err(_) => {
            set_last_error("internal panic in glint_tts_split_sentences_json");
            ptr::null_mut()
        }
    }
}

/// Synthesize one sentence into a little-endian mono PCM16 buffer (no WAV header).
///
/// `voice` may be null or empty (default voice 0). On success returns a pointer to
/// `*out_len` `i16` samples (free with `glint_tts_free_buffer(ptr as *mut u8, *out_len * 2)`),
/// writes `*out_sample_rate` / `*out_duration_ms` when those pointers are non-null, and
/// returns non-null. On failure returns null, writes 0 to the out parameters, and records the
/// reason in the thread-local last error (pure punctuation / empty input reports
/// `EmptySentence`). `out_len` must not be null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn glint_tts_synthesize_pcm16(
    handle: *const GlintTtsHandle,
    sentence: *const c_char,
    voice: *const c_char,
    speed: f32,
    seed: u32,
    out_len: *mut usize,
    out_sample_rate: *mut u32,
    out_duration_ms: *mut u32,
) -> *mut i16 {
    if !out_len.is_null() {
        // SAFETY: caller passes a valid writable `usize` pointer (checked non-null).
        unsafe {
            *out_len = 0;
        }
    }
    if !out_sample_rate.is_null() {
        // SAFETY: caller passes a valid writable `u32` pointer (checked non-null).
        unsafe {
            *out_sample_rate = 0;
        }
    }
    if !out_duration_ms.is_null() {
        // SAFETY: caller passes a valid writable `u32` pointer (checked non-null).
        unsafe {
            *out_duration_ms = 0;
        }
    }

    let result = catch_unwind(AssertUnwindSafe(|| -> Result<*mut i16, EngineError> {
        if handle.is_null() {
            return Err(EngineError::invalid_arg("handle must not be null"));
        }
        if out_len.is_null() {
            return Err(EngineError::invalid_arg("out_len must not be null"));
        }
        // SAFETY: caller guarantees a valid NUL-terminated UTF-8 C string (or null).
        let sentence = unsafe { read_required_str(sentence, "sentence") }?;
        // SAFETY: caller guarantees a valid NUL-terminated UTF-8 C string (or null).
        let voice = unsafe { read_optional_str(voice, "voice") }?;
        // SAFETY: caller passes a live handle (checked non-null).
        let handle_ref = unsafe { &*handle };
        let out = handle_ref
            .engine
            .synthesize_sentence_pcm16(sentence, voice, speed, seed)?;

        // Leak an exact-sized `Box<[i16]>`; `glint_tts_free_buffer` reconstructs the identical
        // slice layout from `(ptr, byte_len)`.
        let mut boxed = out.pcm16.into_boxed_slice();
        let len = boxed.len();
        let samples_ptr = boxed.as_mut_ptr();
        std::mem::forget(boxed);

        // SAFETY: out pointers were validated non-null (where required) by the caller contract.
        unsafe {
            *out_len = len;
            if !out_sample_rate.is_null() {
                *out_sample_rate = out.sample_rate;
            }
            if !out_duration_ms.is_null() {
                *out_duration_ms = out.duration_ms;
            }
        }
        Ok(samples_ptr)
    }));

    match result {
        Ok(Ok(ptr)) => ptr,
        Ok(Err(err)) => {
            set_last_error(&engine_error_message(&err));
            ptr::null_mut()
        }
        Err(_) => {
            set_last_error("internal panic in glint_tts_synthesize_pcm16");
            ptr::null_mut()
        }
    }
}

/// Free a PCM16 buffer returned by `glint_tts_synthesize_pcm16`.
///
/// `byte_len` must be `out_len * 2` from the same call. The buffer was allocated as a
/// `Box<[i16]>` slice, so it is reconstructed with the exact same layout (len = byte_len / 2,
/// align = 2); null pointers and zero lengths are no-ops.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn glint_tts_free_buffer(ptr: *mut u8, byte_len: usize) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if ptr.is_null() || byte_len == 0 || byte_len % 2 != 0 {
            return;
        }
        let sample_len = byte_len / 2;
        // SAFETY: `ptr`/`byte_len` come from the `Box<[i16]>` leak in
        // `glint_tts_synthesize_pcm16`; rebuilding `Box<[i16]>` with the same length frees it
        // with the identical layout (size = byte_len, align = align_of::<i16>()).
        let slice_ptr = ptr::slice_from_raw_parts_mut(ptr.cast::<i16>(), sample_len);
        unsafe {
            drop(Box::from_raw(slice_ptr));
        }
    }));
}

/// Free a C string allocated by this library (`glint_tts_split_sentences_json`). Null-safe.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn glint_tts_free_string(ptr: *mut c_char) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if !ptr.is_null() {
            // SAFETY: `ptr` came from `CString::into_raw` in this module.
            unsafe {
                drop(CString::from_raw(ptr));
            }
        }
    }));
}
