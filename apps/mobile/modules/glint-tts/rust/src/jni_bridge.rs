//! Android JNI bridge for `com.glint.tts.GlintTtsNativeBridge` (Kotlin `object`).
//!
//! Every exported function is `#[unsafe(no_mangle)] pub extern "system" fn` wrapped in
//! `catch_unwind(AssertUnwindSafe(..))` so a Rust panic never unwinds across the JNI boundary.
//! Failures record a message in the same thread-local slot as the C ABI (`nativeLastError`
//! returns and clears it).
//!
//! `nativeSynthesizeSentence` returns a flat little-endian binary protocol (no reflection):
//!
//! ```text
//! Header (20 bytes):
//!   [0..4]   status: i32        (0 = OK, 100 = EMPTY_SENTENCE, 1..4 = other error codes)
//!   [4..8]   sampleRate: u32    (24000 on failure)
//!   [8..12]  durationMs: u32    (0 on failure)
//!   [12..16] pcmByteLen: u32    (pcm16.len() * 2; 0 on failure)
//!   [16..20] metaByteLen: u32   (timings JSON bytes on success; error message bytes on failure)
//! Payload:
//!   pcm16 little-endian bytes (pcm16.len() * 2 bytes) followed by `metaByteLen` UTF-8 bytes.
//! ```
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::ptr;

use jni::JNIEnv;
use jni::objects::{JByteArray, JObject, JString};
use jni::sys::{jbyteArray, jfloat, jint, jlong, jstring};

use crate::engine::{EngineError, ErrorCode, MandarinEngine, SentencePcmOutput};
use crate::ffi::{
    GlintTtsHandle, SplitSentenceJson, engine_error_message, set_last_error, take_last_error,
};

const DEFAULT_SENTENCE_MAX_CHARS: usize = 60;
const ERROR_SAMPLE_RATE: u32 = 24_000;

fn handle_to_jlong(engine: MandarinEngine) -> jlong {
    let raw = Box::into_raw(Box::new(GlintTtsHandle { engine }));
    raw as usize as jlong
}

/// # Safety
/// `handle` must be 0 or a live handle created by `handle_to_jlong` and not yet destroyed.
unsafe fn engine_ref<'a>(handle: jlong) -> Result<&'a MandarinEngine, EngineError> {
    if handle == 0 {
        return Err(EngineError::invalid_arg("handle is null"));
    }
    let raw = handle as usize as *const GlintTtsHandle;
    // SAFETY: non-zero handles come from `Box::into_raw` in `handle_to_jlong` and stay alive
    // until `nativeDestroy`; null is handled above.
    match unsafe { raw.as_ref() } {
        Some(handle_ref) => Ok(&handle_ref.engine),
        None => Err(EngineError::invalid_arg("handle is null")),
    }
}

/// # Safety
/// `value` must be a valid `JString` reference passed to the native method (may wrap null).
unsafe fn read_jstring_optional(
    env: &mut JNIEnv<'_>,
    value: &JString<'_>,
) -> Result<Option<String>, String> {
    if value.as_raw().is_null() {
        return Ok(None);
    }
    let java_str = env
        .get_string(value)
        .map_err(|e| format!("failed to read Java string: {e}"))?;
    Ok(Some(String::from(java_str)))
}

/// # Safety
/// Same as [`read_jstring_optional`]; null is an error.
unsafe fn read_jstring_required(
    env: &mut JNIEnv<'_>,
    value: &JString<'_>,
    name: &str,
) -> Result<String, String> {
    // SAFETY: forwarded from this function's caller contract.
    let value = unsafe { read_jstring_optional(env, value) }?;
    value.ok_or_else(|| format!("{name} must not be null"))
}

/// # Safety
/// `array` must be a valid `JByteArray` reference passed to the native method (may wrap null).
unsafe fn read_byte_array<'local>(
    env: &mut JNIEnv<'local>,
    array: JByteArray<'local>,
) -> Result<Vec<u8>, String> {
    if array.as_raw().is_null() {
        return Ok(Vec::new());
    }
    let len = env
        .get_array_length(&array)
        .map_err(|e| format!("get_array_length failed: {e}"))?;
    if len <= 0 {
        return Ok(Vec::new());
    }
    let signed = env
        .convert_byte_array(array)
        .map_err(|e| format!("convert_byte_array failed: {e}"))?;
    Ok(signed.into_iter().map(|b| b as u8).collect())
}

fn byte_array_from_bytes<'local>(
    env: &mut JNIEnv<'local>,
    bytes: &[u8],
) -> Result<JByteArray<'local>, String> {
    env.byte_array_from_slice(bytes)
        .map_err(|e| format!("byte_array_from_slice failed: {e}"))
}

fn push_header(
    out: &mut Vec<u8>,
    status: i32,
    sample_rate: u32,
    duration_ms: u32,
    pcm_len: u32,
    meta_len: u32,
) {
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&duration_ms.to_le_bytes());
    out.extend_from_slice(&pcm_len.to_le_bytes());
    out.extend_from_slice(&meta_len.to_le_bytes());
}

/// Protocol-valid failure envelope: `pcmByteLen = 0`, `sampleRate = 24000`, `durationMs = 0`,
/// `meta` = UTF-8 error message.
fn failure_response(status: i32, message: &str) -> Vec<u8> {
    let bytes = message.as_bytes();
    let meta_len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    let meta = &bytes[..meta_len as usize];
    let mut out = Vec::with_capacity(20 + meta.len());
    push_header(&mut out, status, ERROR_SAMPLE_RATE, 0, 0, meta_len);
    out.extend_from_slice(meta);
    out
}

/// Success envelope: `status = 0`, `pcmByteLen = pcm16.len() * 2`, `meta` = camelCase timings
/// JSON (`[{"utf16Start":..,"utf16End":..,"startMs":..,"endMs":..,"text":".."}]`).
fn success_response(out: &SentencePcmOutput) -> Result<Vec<u8>, String> {
    let meta = serde_json::to_string(&out.timings)
        .map_err(|e| format!("failed to serialize timings JSON: {e}"))?;
    let meta_bytes = meta.as_bytes();
    let meta_len = u32::try_from(meta_bytes.len())
        .map_err(|_| "timings JSON exceeds u32::MAX bytes".to_string())?;
    let pcm_byte_len = out
        .pcm16
        .len()
        .checked_mul(2)
        .ok_or_else(|| "pcm16 byte length overflow".to_string())?;
    let pcm_len = u32::try_from(pcm_byte_len)
        .map_err(|_| "pcm16 byte length exceeds u32::MAX".to_string())?;
    let mut payload = Vec::with_capacity(20 + pcm_byte_len + meta_bytes.len());
    push_header(
        &mut payload,
        0,
        out.sample_rate,
        out.duration_ms,
        pcm_len,
        meta_len,
    );
    for sample in &out.pcm16 {
        payload.extend_from_slice(&sample.to_le_bytes());
    }
    payload.extend_from_slice(meta_bytes);
    Ok(payload)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_glint_tts_GlintTtsNativeBridge_nativeCreateFromBytes<'local>(
    mut env: JNIEnv<'local>,
    _obj: JObject<'local>,
    tts_bytes: JByteArray<'local>,
    yomi_bytes: JByteArray<'local>,
) -> jlong {
    let outcome = catch_unwind(AssertUnwindSafe(|| -> Result<jlong, String> {
        // SAFETY: JNI guarantees the parameters are valid local references for this call.
        let tts = unsafe { read_byte_array(&mut env, tts_bytes) }?;
        if tts.is_empty() {
            return Err("tts_bytes must not be empty".to_string());
        }
        // SAFETY: same as above; a null or empty yomi array disables neural yomi.
        let yomi = unsafe { read_byte_array(&mut env, yomi_bytes) }?;
        let yomi_opt = if yomi.is_empty() {
            None
        } else {
            Some(yomi.as_slice())
        };
        let engine = MandarinEngine::from_bytes(&tts, yomi_opt).map_err(|e| engine_error_message(&e))?;
        Ok(handle_to_jlong(engine))
    }));

    match outcome {
        Ok(Ok(handle)) => handle,
        Ok(Err(message)) => {
            set_last_error(&message);
            0
        }
        Err(_) => {
            set_last_error("internal panic in nativeCreateFromBytes");
            0
        }
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_glint_tts_GlintTtsNativeBridge_nativeCreateFromPaths<'local>(
    mut env: JNIEnv<'local>,
    _obj: JObject<'local>,
    tts_path: JString<'local>,
    yomi_path: JString<'local>,
) -> jlong {
    let outcome = catch_unwind(AssertUnwindSafe(|| -> Result<jlong, String> {
        // SAFETY: JNI guarantees the parameters are valid local references for this call.
        let tts_path = unsafe { read_jstring_required(&mut env, &tts_path, "tts_path") }?;
        if tts_path.is_empty() {
            return Err("tts_path must not be empty".to_string());
        }
        // SAFETY: same as above; `yomi_path` may be null or empty.
        let yomi_path = unsafe { read_jstring_optional(&mut env, &yomi_path) }?;
        let yomi_path = yomi_path.filter(|path| !path.is_empty());
        let engine = MandarinEngine::from_paths(
            Path::new(&tts_path),
            yomi_path.as_deref().map(Path::new),
        )
        .map_err(|e| engine_error_message(&e))?;
        Ok(handle_to_jlong(engine))
    }));

    match outcome {
        Ok(Ok(handle)) => handle,
        Ok(Err(message)) => {
            set_last_error(&message);
            0
        }
        Err(_) => {
            set_last_error("internal panic in nativeCreateFromPaths");
            0
        }
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_glint_tts_GlintTtsNativeBridge_nativeDestroy<'local>(
    _env: JNIEnv<'local>,
    _obj: JObject<'local>,
    handle: jlong,
) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if handle == 0 {
            return;
        }
        let raw = handle as usize as *mut GlintTtsHandle;
        if !raw.is_null() {
            // SAFETY: non-zero handle came from `handle_to_jlong` and is destroyed once here.
            unsafe {
                drop(Box::from_raw(raw));
            }
        }
    }));
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_glint_tts_GlintTtsNativeBridge_nativeSampleRate<'local>(
    _env: JNIEnv<'local>,
    _obj: JObject<'local>,
    handle: jlong,
) -> jint {
    let outcome = catch_unwind(AssertUnwindSafe(|| -> jint {
        if handle == 0 {
            return 0;
        }
        // SAFETY: non-zero handle is alive until `nativeDestroy`.
        let engine = match unsafe { engine_ref(handle) } {
            Ok(engine) => engine,
            Err(_) => return 0,
        };
        jint::try_from(engine.sample_rate()).unwrap_or(0)
    }));

    match outcome {
        Ok(rate) => rate,
        Err(_) => {
            set_last_error("internal panic in nativeSampleRate");
            0
        }
    }
}

fn split_sentences_json(
    env: &mut JNIEnv<'_>,
    text: &JString<'_>,
    max_chars: jint,
) -> Result<String, String> {
    // SAFETY: `text` is a valid JString local reference for this call (may wrap null).
    let text = unsafe { read_jstring_required(env, text, "text") }?;
    let max_chars = if max_chars <= 0 {
        DEFAULT_SENTENCE_MAX_CHARS
    } else {
        max_chars as usize
    };
    let sentences = MandarinEngine::split_sentences(&text, max_chars);
    let payload: Vec<SplitSentenceJson<'_>> = sentences
        .iter()
        .map(|s| SplitSentenceJson {
            text: &s.text,
            utf16_start: s.utf16_start,
            utf16_end: s.utf16_end,
        })
        .collect();
    serde_json::to_string(&payload)
        .map_err(|e| format!("failed to serialize sentences JSON: {e}"))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_glint_tts_GlintTtsNativeBridge_nativeSplitSentences<'local>(
    mut env: JNIEnv<'local>,
    _obj: JObject<'local>,
    text: JString<'local>,
    max_chars: jint,
) -> jstring {
    let outcome = catch_unwind(AssertUnwindSafe(|| -> jstring {
        let json = match split_sentences_json(&mut env, &text, max_chars) {
            Ok(json) => json,
            Err(message) => {
                set_last_error(&message);
                "[]".to_string()
            }
        };
        match env.new_string(json) {
            Ok(java_str) => java_str.into_raw(),
            Err(e) => {
                set_last_error(&format!("failed to create Java string: {e}"));
                ptr::null_mut()
            }
        }
    }));

    match outcome {
        Ok(ptr) => ptr,
        Err(_) => {
            set_last_error("internal panic in nativeSplitSentences");
            ptr::null_mut()
        }
    }
}

fn synthesize_envelope(
    env: &mut JNIEnv<'_>,
    handle: jlong,
    sentence: &JString<'_>,
    voice: &JString<'_>,
    speed: f32,
    seed: i32,
) -> Result<Vec<u8>, EngineError> {
    // SAFETY: non-zero handle is alive until `nativeDestroy`.
    let engine = unsafe { engine_ref(handle) }?;
    // SAFETY: `sentence`/`voice` are valid JString local references for this call.
    let sentence = unsafe { read_jstring_required(env, sentence, "sentence") }
        .map_err(EngineError::invalid_arg)?;
    // SAFETY: same as above; `voice` may be null or empty (default voice 0).
    let voice = unsafe { read_jstring_optional(env, voice) }.map_err(EngineError::invalid_arg)?;
    let voice = voice.filter(|v| !v.is_empty());
    let out = engine.synthesize_sentence_pcm16(&sentence, voice.as_deref(), speed, seed as u32)?;
    success_response(&out).map_err(EngineError::synthesis)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_glint_tts_GlintTtsNativeBridge_nativeSynthesizeSentence<'local>(
    mut env: JNIEnv<'local>,
    _obj: JObject<'local>,
    handle: jlong,
    sentence: JString<'local>,
    voice: JString<'local>,
    speed: jfloat,
    seed: jint,
) -> jbyteArray {
    let outcome = catch_unwind(AssertUnwindSafe(|| -> jbyteArray {
        let payload = match synthesize_envelope(&mut env, handle, &sentence, &voice, speed, seed) {
            Ok(payload) => payload,
            Err(err) => {
                set_last_error(&engine_error_message(&err));
                failure_response(err.code as i32, &err.message)
            }
        };
        match byte_array_from_bytes(&mut env, &payload) {
            Ok(array) => array.into_raw(),
            Err(message) => {
                set_last_error(&message);
                ptr::null_mut()
            }
        }
    }));

    match outcome {
        Ok(ptr) => ptr,
        Err(_) => {
            // Panic fallback: a protocol-valid failure envelope (status 4) instead of a
            // malformed buffer, so the Kotlin parser always sees a complete 20-byte header.
            let message = "internal panic in nativeSynthesizeSentence";
            set_last_error(message);
            let payload = failure_response(ErrorCode::Unsupported as i32, message);
            byte_array_from_bytes(&mut env, &payload)
                .map(|array| array.into_raw())
                .unwrap_or_else(|_| ptr::null_mut())
        }
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_glint_tts_GlintTtsNativeBridge_nativeLastError<'local>(
    mut env: JNIEnv<'local>,
    _obj: JObject<'local>,
) -> jstring {
    let outcome = catch_unwind(AssertUnwindSafe(|| -> jstring {
        let message = take_last_error();
        match env.new_string(message) {
            Ok(java_str) => java_str.into_raw(),
            Err(_) => ptr::null_mut(),
        }
    }));

    match outcome {
        Ok(ptr) => ptr,
        Err(_) => ptr::null_mut(),
    }
}
