//! Pure-Rust `zh-l1-1` frontend: maps Mandarin layer-1 symbols and tones to model token ids
//! and stress marks. Ported from the reference `frontend.rs` with the Japanese layout,
//! the Japanese devoicing rule, and the tracked-sentence helpers removed (the Mandarin path
//! never uses them).
use std::collections::{HashMap, HashSet};

const PAD: &str = "<pad>";
const BOS: &str = "<bos>";
const EOS: &str = "<eos>";
const SP: &str = "<sp>";
const UNK: &str = "<unk>";

const LAYOUT_ZH_L1_1: &str = "zh-l1-1";
const DEVOICE_NONE: &str = "none";

/// Symbols of the `zh-l1-1` layout that are not phonemes and therefore never count as
/// pronounceable content.
fn is_zh_non_phone(s: &str) -> bool {
    matches!(s, "#1" | "#2" | "," | "." | "?" | "!" | "—" | "…")
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelInput {
    pub symbols: Vec<String>,
    pub ids: Vec<usize>,
    pub stress: Vec<usize>,
    pub unknown: Vec<String>,
}

pub struct Frontend {
    id_map: HashMap<String, usize>,
    phones: HashSet<String>,
    unk_id: usize,
}

impl Frontend {
    /// Validate the model's layout metadata and build the `zh-l1-1` symbol id map.
    ///
    /// `chibi-tts` only accepts `zh-l1-1` with the `none` devoicing rule, so any other
    /// combination is rejected here as well.
    pub fn for_layout(symbols: &[String], layout: &str, devoice_rule: &str) -> Result<Self, String> {
        if layout != LAYOUT_ZH_L1_1 {
            return Err(format!(
                "unsupported input layout '{layout}'; expected '{LAYOUT_ZH_L1_1}'"
            ));
        }
        if devoice_rule != DEVOICE_NONE {
            return Err(format!(
                "unsupported devoice rule '{devoice_rule}' for {LAYOUT_ZH_L1_1}; expected '{DEVOICE_NONE}'"
            ));
        }
        let id_map: HashMap<String, usize> = symbols
            .iter()
            .enumerate()
            .map(|(idx, sym)| (sym.clone(), idx))
            .collect();
        let unk_id = *id_map
            .get(UNK)
            .ok_or_else(|| format!("model symbol inventory lacks {UNK}"))?;
        let phones: HashSet<String> = symbols
            .iter()
            .filter(|s| {
                let sym = s.as_str();
                if matches!(sym, PAD | BOS | EOS | SP | UNK) {
                    return false;
                }
                !is_zh_non_phone(sym)
            })
            .cloned()
            .collect();
        Ok(Self {
            id_map,
            phones,
            unk_id,
        })
    }

    /// Validate `zh-l1-1` layer-1 input (`<bos> ... <eos>` with one tone per symbol) and
    /// convert it into model token ids and stress marks for `pitch_values` tone levels.
    ///
    /// Returns `Ok(None)` when the input is empty or contains no pronounceable symbol.
    pub fn from_layer1(
        &self,
        layer_symbols: &[String],
        pitch: &[u8],
        pitch_values: usize,
    ) -> Result<Option<ModelInput>, String> {
        if layer_symbols.len() != pitch.len() {
            return Err(format!(
                "layer 1 needs as many pitch values as symbols; got {} symbols and {} pitch values",
                layer_symbols.len(),
                pitch.len()
            ));
        }
        if layer_symbols.is_empty() {
            return Ok(None);
        }
        if layer_symbols.first().map(String::as_str) != Some(BOS)
            || layer_symbols.last().map(String::as_str) != Some(EOS)
        {
            return Err("layer 1 must start with <bos> and end with <eos>".into());
        }
        if pitch_values == 0 {
            return Err("model pitch_values must be positive".into());
        }
        if let Some(&wrong) = pitch.iter().find(|&&v| (v as usize) >= pitch_values) {
            return Err(format!(
                "layer 1 has pitch value {wrong}; expected 0..{}",
                pitch_values - 1
            ));
        }

        let mut unknown = Vec::new();
        let mut named = Vec::with_capacity(layer_symbols.len());
        let mut has_pronounceable = false;
        for sym in layer_symbols {
            if self.id_map.contains_key(sym) {
                if self.phones.contains(sym) || sym == UNK {
                    has_pronounceable = true;
                }
                named.push(sym.clone());
            } else {
                unknown.push(sym.clone());
                has_pronounceable = true;
                named.push(UNK.to_string());
            }
        }
        if !has_pronounceable {
            return Ok(None);
        }

        let stress: Vec<usize> = pitch.iter().map(|&p| p as usize).collect();
        let ids: Vec<usize> = named
            .iter()
            .map(|s| self.id_map.get(s).copied().unwrap_or(self.unk_id))
            .collect();

        Ok(Some(ModelInput {
            symbols: named,
            ids,
            stress,
            unknown,
        }))
    }
}
