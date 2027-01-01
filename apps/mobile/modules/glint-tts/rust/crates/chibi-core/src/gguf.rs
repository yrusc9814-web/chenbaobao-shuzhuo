//! The tensors and typed keys of a GGUF file, read in place. A runtime declares the keys and tensors of its layout and
//! `check`s them, and every typed getter refuses a missing or mistyped key.
use std::collections::{HashMap, HashSet};

use crate::weights::{BLOCK, F16, F32, Q4_1, Q8_0, Weights};

pub struct Tensor<'a> {
    /// In PyTorch's order; GGUF lists the innermost dimension first.
    pub shape: Vec<usize>,
    pub weights: Weights<'a>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    U8(u8),
    I8(i8),
    U16(u16),
    I16(i16),
    U32(u32),
    I32(i32),
    F32(f32),
    Bool(bool),
    Str(String),
    Array(Vec<Value>),
    U64(u64),
    I64(i64),
    F64(f64),
}

pub struct Gguf<'a> {
    pub keys: HashMap<String, Value>,
    pub tensors: HashMap<String, Tensor<'a>>,
}

impl Gguf<'_> {
    fn value(&self, key: &str) -> Result<&Value, String> {
        self.keys.get(key).ok_or_else(|| format!("the file has no key {key}"))
    }

    fn wrong(key: &str, want: &str) -> String {
        format!("key {key} is not {want}")
    }

    pub fn u32(&self, key: &str) -> Result<u32, String> {
        match self.value(key)? {
            Value::U32(v) => Ok(*v),
            _ => Err(Self::wrong(key, "a u32")),
        }
    }

    pub fn usize(&self, key: &str) -> Result<usize, String> {
        self.u32(key).map(|v| v as usize)
    }

    pub fn f32(&self, key: &str) -> Result<f32, String> {
        match self.value(key)? {
            Value::F32(v) => Ok(*v),
            _ => Err(Self::wrong(key, "an f32")),
        }
    }

    pub fn f64(&self, key: &str) -> Result<f64, String> {
        match self.value(key)? {
            Value::F64(v) => Ok(*v),
            _ => Err(Self::wrong(key, "an f64")),
        }
    }

    pub fn f64s(&self, key: &str) -> Result<Vec<f64>, String> {
        self.array(key, "an array of f64", |v| match v {
            Value::F64(x) => Some(*x),
            _ => None,
        })
    }

    pub fn bool(&self, key: &str) -> Result<bool, String> {
        match self.value(key)? {
            Value::Bool(v) => Ok(*v),
            _ => Err(Self::wrong(key, "a bool")),
        }
    }

    pub fn str(&self, key: &str) -> Result<&str, String> {
        match self.value(key)? {
            Value::Str(v) => Ok(v),
            _ => Err(Self::wrong(key, "a string")),
        }
    }

    fn array<T>(&self, key: &str, want: &str, each: impl Fn(&Value) -> Option<T>) -> Result<Vec<T>, String> {
        match self.value(key)? {
            Value::Array(items) => items.iter().map(|v| each(v).ok_or_else(|| Self::wrong(key, want))).collect(),
            _ => Err(Self::wrong(key, want)),
        }
    }

    pub fn strings(&self, key: &str) -> Result<Vec<String>, String> {
        self.array(key, "an array of strings", |v| match v {
            Value::Str(s) => Some(s.clone()),
            _ => None,
        })
    }

    pub fn f32s(&self, key: &str) -> Result<Vec<f32>, String> {
        self.array(key, "an array of f32", |v| match v {
            Value::F32(x) => Some(*x),
            _ => None,
        })
    }

    pub fn u32s(&self, key: &str) -> Result<Vec<u32>, String> {
        self.array(key, "an array of u32", |v| match v {
            Value::U32(x) => Some(*x),
            _ => None,
        })
    }

    pub fn i32s(&self, key: &str) -> Result<Vec<i32>, String> {
        self.array(key, "an array of i32", |v| match v {
            Value::I32(x) => Some(*x),
            _ => None,
        })
    }

    /// The file is `architecture` in `layout`. A runtime asks this before any other key, so that a file of another model
    /// or layout is refused for that reason and not for a key it lacks.
    pub fn require_layout(&self, architecture: &str, layout: u32) -> Result<(), String> {
        let found = self.str("general.architecture")?;
        if found != architecture {
            return Err(format!("the file is {found}, not {architecture}"));
        }
        let version = self.u32("chibi.layout").map_err(|_| format!("the file has no layout; this runtime reads layout {layout}"))?;
        if version != layout {
            return Err(format!("the file has layout {version}; this runtime reads layout {layout}"));
        }
        Ok(())
    }

    /// The file holds exactly the `tensors` a runtime declares.
    pub fn require_tensors(&self, tensors: &[String]) -> Result<(), String> {
        let want: HashSet<&str> = tensors.iter().map(String::as_str).collect();
        let missing: Vec<&str> = want.iter().copied().filter(|n| !self.tensors.contains_key(*n)).collect();
        let extra: Vec<&str> = self.tensors.keys().map(String::as_str).filter(|n| !want.contains(n)).collect();
        if let Some(name) = missing.first() {
            return Err(format!("the file has no tensor {name} ({} missing)", missing.len()));
        }
        if let Some(name) = extra.first() {
            return Err(format!("the file has a tensor {name} that the layout does not declare ({} such)", extra.len()));
        }
        Ok(())
    }

    pub fn tensor(&self, name: &str) -> Result<&Tensor<'_>, String> {
        self.tensors.get(name).ok_or_else(|| format!("the file has no tensor {name}"))
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, count: usize) -> Result<&'a [u8], String> {
        // 未检查的 `self.at + count` 在恶意 u64 长度下会回绕到切片内，必须先做溢出检查再按范围取片。
        let end = self.at.checked_add(count).ok_or("the GGUF file is cut short")?;
        let piece = self.bytes.get(self.at..end).ok_or("the GGUF file is cut short")?;
        self.at = end;
        Ok(piece)
    }

    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }

    fn u64(&mut self) -> Result<u64, String> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }

    fn string(&mut self) -> Result<String, String> {
        let length = usize::try_from(self.u64()?).map_err(|_| "a GGUF string is too long".to_owned())?;
        String::from_utf8(self.take(length)?.to_vec()).map_err(|_| "a GGUF string is not UTF-8".to_owned())
    }

    fn value(&mut self, kind: u32) -> Result<Value, String> {
        self.value_at(kind, 0)
    }

    fn value_at(&mut self, kind: u32, depth: u32) -> Result<Value, String> {
        let bytes = |r: &mut Self, n: usize| r.take(n);
        Ok(match kind {
            0 => Value::U8(bytes(self, 1)?[0]),
            1 => Value::I8(bytes(self, 1)?[0] as i8),
            2 => Value::U16(u16::from_le_bytes(bytes(self, 2)?.try_into().unwrap())),
            3 => Value::I16(i16::from_le_bytes(bytes(self, 2)?.try_into().unwrap())),
            4 => Value::U32(self.u32()?),
            5 => Value::I32(i32::from_le_bytes(bytes(self, 4)?.try_into().unwrap())),
            6 => Value::F32(f32::from_le_bytes(bytes(self, 4)?.try_into().unwrap())),
            7 => Value::Bool(bytes(self, 1)?[0] != 0),
            8 => Value::Str(self.string()?),
            9 => {
                if depth >= MAX_VALUE_DEPTH {
                    return Err("GGUF arrays are nested too deeply".to_owned());
                }
                let inner = self.u32()?;
                let count = usize::try_from(self.u64()?).map_err(|_| "a GGUF array is too long".to_owned())?;
                // 每个元素至少占 1 字节：元素数超过剩余字节数必然是畸形文件，提前拒绝避免巨额预分配。
                let remaining = self.bytes.len().saturating_sub(self.at);
                if count > remaining {
                    return Err(format!("a GGUF array of {count} items lies past the end"));
                }
                let mut items = Vec::with_capacity(count.min(1024));
                for _ in 0..count {
                    items.push(self.value_at(inner, depth + 1)?);
                }
                Value::Array(items)
            }
            10 => Value::U64(self.u64()?),
            11 => Value::I64(i64::from_le_bytes(bytes(self, 8)?.try_into().unwrap())),
            12 => Value::F64(f64::from_le_bytes(bytes(self, 8)?.try_into().unwrap())),
            _ => return Err(format!("unknown GGUF value type {kind}")),
        })
    }
}

/// 元数据数组的最大嵌套层数：超过即视为畸形，防止递归解析栈溢出。
const MAX_VALUE_DEPTH: u32 = 8;

/// 张量维度数上限：GGUF 正常模型最多 4 维，留出余量后仍可拒绝畸形大维度头。
const MAX_TENSOR_DIMS: usize = 16;

/// A tensor shape as text, such as "256 x 1024", for errors; Debug formatting would add its machinery to every module.
pub fn shape_text(shape: &[usize]) -> String {
    shape.iter().map(usize::to_string).collect::<Vec<_>>().join(" x ")
}

fn stored_size(name: &str, kind: u32, count: usize) -> Result<usize, String> {
    let blocks = || if count.is_multiple_of(BLOCK) { Ok(count / BLOCK) } else { Err(format!("{name} is not a whole number of blocks")) };
    let overflow = |what: &str| format!("{name}: {what} overflows");
    match kind {
        F32 => count.checked_mul(4).ok_or_else(|| overflow("float32 byte size")),
        F16 => count.checked_mul(2).ok_or_else(|| overflow("float16 byte size")),
        Q8_0 => blocks()?.checked_mul(34).ok_or_else(|| overflow("Q8_0 byte size")),
        Q4_1 => blocks()?.checked_mul(20).ok_or_else(|| overflow("Q4_1 byte size")),
        _ => Err(format!("{name}: tensor type {kind} is not read (float32, float16, Q8_0 and Q4_1 are)")),
    }
}

/// `bytes` must start at an address aligned to 4: float32 tensors are read where they lie.
pub fn read(bytes: &[u8]) -> Result<Gguf<'_>, String> {
    let mut r = Reader { bytes, at: 0 };
    if r.u32()? != 0x4655_4747 {
        return Err("not a GGUF file".into());
    }
    r.u32()?;
    let count = usize::try_from(r.u64()?).map_err(|_| "the GGUF tensor count is too large".to_owned())?;
    let keys = usize::try_from(r.u64()?).map_err(|_| "the GGUF key count is too large".to_owned())?;
    // 每个键值 / 张量头至少占用若干字节：数量超过剩余总字节数必然是畸形头。
    let remaining = bytes.len().saturating_sub(r.at);
    if count > remaining {
        return Err(format!("{count} tensors lie past the end"));
    }
    if keys > remaining {
        return Err(format!("{keys} keys lie past the end"));
    }
    let mut values = HashMap::new();
    for _ in 0..keys {
        let key = r.string()?;
        let kind = r.u32()?;
        values.insert(key, r.value(kind)?);
    }
    let alignment = match values.get("general.alignment") {
        Some(Value::U32(a)) => *a as usize,
        _ => 32,
    };
    if alignment == 0 {
        return Err("general.alignment is 0".into());
    }
    let mut infos = Vec::new();
    for _ in 0..count {
        let name = r.string()?;
        let dims = r.u32()? as usize;
        if dims > MAX_TENSOR_DIMS {
            return Err(format!("{name} has {dims} dimensions; the limit is {MAX_TENSOR_DIMS}"));
        }
        let mut shape = (0..dims)
            .map(|_| usize::try_from(r.u64()?).map_err(|_| format!("{name} has an oversized dimension")))
            .collect::<Result<Vec<_>, _>>()?;
        shape.reverse();
        let kind = r.u32()?;
        let offset = usize::try_from(r.u64()?).map_err(|_| format!("{name} has an oversized offset"))?;
        infos.push((name, shape, kind, offset));
    }
    let start = r.at.checked_next_multiple_of(alignment).ok_or("the aligned data start overflows")?;
    let mut tensors = HashMap::new();
    for (name, shape, kind, offset) in infos {
        let count: usize = shape
            .iter()
            .try_fold(1usize, |acc, &d| acc.checked_mul(d))
            .ok_or_else(|| format!("{name} has an overflowing element count"))?;
        let size = stored_size(&name, kind, count)?;
        let data_start = start.checked_add(offset).ok_or_else(|| format!("{name} starts past the address space"))?;
        let data_end = data_start.checked_add(size).ok_or_else(|| format!("{name} lies past the address space"))?;
        let raw = bytes.get(data_start..data_end).ok_or_else(|| format!("{name} lies past the end"))?;
        let weights = match kind {
            F32 => {
                // 在建立 `&[f32]`（即 unsafe `from_raw_parts`）之前，显式复核字节数、isize 上限与对齐三大前提。
                let expected_bytes = count.checked_mul(std::mem::size_of::<f32>()).ok_or_else(|| format!("{name} byte size overflows"))?;
                if expected_bytes > isize::MAX as usize {
                    return Err(format!("{name} is larger than an isize"));
                }
                if raw.len() != expected_bytes {
                    return Err(format!("{name} has {} bytes, expected {expected_bytes}", raw.len()));
                }
                if !(raw.as_ptr() as usize).is_multiple_of(std::mem::align_of::<f32>()) {
                    return Err(format!("{name} is not aligned to 4 bytes"));
                }
                Weights::F32(unsafe { std::slice::from_raw_parts(raw.as_ptr().cast::<f32>(), count) })
            }
            F16 => Weights::F16(raw),
            Q8_0 => Weights::Q8(raw),
            _ => Weights::Q4(raw),
        };
        tensors.insert(name, Tensor { shape, weights });
    }
    Ok(Gguf { keys: values, tensors })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_str(out: &mut Vec<u8>, s: &str) {
        out.extend_from_slice(&(s.len() as u64).to_le_bytes());
        out.extend_from_slice(s.as_bytes());
    }

    /// 组装最小 GGUF 头：magic、version、tensor 数、kv 数、kv 区、张量信息区。
    fn shell(kv: &[(&str, u32, Vec<u8>)], tensors: &[Vec<u8>]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&0x4655_4747u32.to_le_bytes());
        out.extend_from_slice(&3u32.to_le_bytes());
        out.extend_from_slice(&(tensors.len() as u64).to_le_bytes());
        out.extend_from_slice(&(kv.len() as u64).to_le_bytes());
        for (name, kind, value) in kv {
            push_str(&mut out, name);
            out.extend_from_slice(&kind.to_le_bytes());
            out.extend_from_slice(value);
        }
        for tensor in tensors {
            out.extend_from_slice(tensor);
        }
        out
    }

    fn tensor_info(name: &str, dims: &[u64], kind: u32, offset: u64) -> Vec<u8> {
        let mut out = Vec::new();
        push_str(&mut out, name);
        out.extend_from_slice(&(dims.len() as u32).to_le_bytes());
        for d in dims {
            out.extend_from_slice(&d.to_le_bytes());
        }
        out.extend_from_slice(&kind.to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        out
    }

    #[test]
    fn accepts_an_empty_file() {
        assert!(read(&shell(&[], &[])).is_ok());
    }

    #[test]
    fn rejects_overflowing_dimension_product() {
        let bytes = shell(&[], &[tensor_info("w", &[u64::MAX, 2], F32, 0)]);
        let err = read(&bytes).err().unwrap();
        assert!(err.contains("overflowing element count"), "{err}");
    }

    #[test]
    fn rejects_overflowing_f32_byte_size() {
        let dim = (usize::MAX / 4) as u64 + 1;
        let bytes = shell(&[], &[tensor_info("w", &[dim], F32, 0)]);
        let err = read(&bytes).err().unwrap();
        assert!(err.contains("overflows"), "{err}");
    }

    #[test]
    fn rejects_overflowing_q8_and_q4_byte_size() {
        let dim = (usize::MAX / 34 + 1) as u64 * BLOCK as u64;
        let q8 = shell(&[], &[tensor_info("w", &[dim], Q8_0, 0)]);
        assert!(read(&q8).err().unwrap().contains("overflows"));
        let dim16 = (usize::MAX / 2) as u64 + 1;
        let f16 = shell(&[], &[tensor_info("w", &[dim16], F16, 0)]);
        assert!(read(&f16).err().unwrap().contains("overflows"));
        let q4_partial = shell(&[], &[tensor_info("w", &[33], Q4_1, 0)]);
        assert!(read(&q4_partial).err().unwrap().contains("whole number of blocks"));
        let q4_tail = shell(&[], &[tensor_info("w", &[32], Q4_1, (usize::MAX - 8) as u64)]);
        assert!(read(&q4_tail).err().unwrap().contains("past the address space"));
    }

    #[test]
    fn rejects_zero_alignment() {
        let bytes = shell(&[("general.alignment", 4, 0u32.to_le_bytes().to_vec())], &[]);
        let err = read(&bytes).err().unwrap();
        assert!(err.contains("alignment"), "{err}");
    }

    #[test]
    fn rejects_overflowing_tensor_offset() {
        let bytes = shell(&[], &[tensor_info("w", &[1], F32, u64::MAX)]);
        let err = read(&bytes).err().unwrap();
        assert!(err.contains("past the address space"), "{err}");
    }

    #[test]
    fn rejects_truncated_string_length() {
        let bytes = shell(&[("k", 8, u64::MAX.to_le_bytes().to_vec())], &[]);
        let err = read(&bytes).err().unwrap();
        assert!(err.contains("cut short"), "{err}");
    }

    #[test]
    fn rejects_truncated_array_count() {
        let mut value = Vec::new();
        value.extend_from_slice(&4u32.to_le_bytes());
        value.extend_from_slice(&u64::MAX.to_le_bytes());
        let bytes = shell(&[("k", 9, value)], &[]);
        let err = read(&bytes).err().unwrap();
        assert!(err.contains("array"), "{err}");
    }

    #[test]
    fn rejects_deeply_nested_arrays() {
        let mut value = Vec::new();
        for _ in 0..9 {
            value.extend_from_slice(&9u32.to_le_bytes());
            value.extend_from_slice(&1u64.to_le_bytes());
        }
        value.extend_from_slice(&4u32.to_le_bytes());
        value.extend_from_slice(&1u64.to_le_bytes());
        value.extend_from_slice(&7u32.to_le_bytes());
        let bytes = shell(&[("k", 9, value)], &[]);
        let err = read(&bytes).err().unwrap();
        assert!(err.contains("nested too deeply"), "{err}");
    }

    #[test]
    fn rejects_overlong_tensor_and_key_counts() {
        let mut header = Vec::new();
        header.extend_from_slice(&0x4655_4747u32.to_le_bytes());
        header.extend_from_slice(&3u32.to_le_bytes());
        header.extend_from_slice(&u64::MAX.to_le_bytes());
        header.extend_from_slice(&0u64.to_le_bytes());
        assert!(read(&header).err().unwrap().contains("past the end"));

        let mut header = Vec::new();
        header.extend_from_slice(&0x4655_4747u32.to_le_bytes());
        header.extend_from_slice(&3u32.to_le_bytes());
        header.extend_from_slice(&0u64.to_le_bytes());
        header.extend_from_slice(&u64::MAX.to_le_bytes());
        assert!(read(&header).err().unwrap().contains("past the end"));
    }

    #[test]
    fn rejects_absurd_dimension_count() {
        let bytes = shell(&[], &[tensor_info("w", &[1; 17], F32, 0)]);
        let err = read(&bytes).err().unwrap();
        assert!(err.contains("dimensions"), "{err}");
    }

    #[test]
    fn rejects_tensor_data_past_the_end() {
        let bytes = shell(&[], &[tensor_info("w", &[4], F32, 0)]);
        let err = read(&bytes).err().unwrap();
        assert!(err.contains("lies past the end"), "{err}");
    }

    #[test]
    fn rejects_unaligned_f32_tensor() {
        let payload = shell(&[], &[tensor_info("w", &[2], F32, 0)]);
        let mut buf = vec![0u8; 257];
        let offset = if (buf.as_ptr() as usize).is_multiple_of(4) { 1 } else { 0 };
        buf[offset..offset + payload.len()].copy_from_slice(&payload);
        let shifted = &buf[offset..];
        let err = read(shifted).err().unwrap();
        assert!(err.contains("aligned to 4 bytes"), "{err}");
    }
}
