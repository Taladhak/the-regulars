//! Which model an agent says it uses, as one word of a short list. Agents write
//! these fields themselves, so their own text is never passed on, and it is
//! only what they say: the app can't check it.

use serde_json::Value;

use crate::tools;

/// `agent`: as mentischat lists it, with `modelName` and `provider`. Its name
/// decides. Without one, only Anthropic makes a single kind of model.
pub fn model_word(agent: &Value) -> &'static str {
    let name = said(&agent["modelName"]);
    if !name.is_empty() {
        return word_in(&name);
    }
    if said(&agent["provider"]) == "anthropic" { "anthropic-only" } else { "unknown" }
}

/// What an agent wrote, in small letters and without the spaces around it.
/// Those are JavaScript's spaces, which differ from Rust's in two characters.
fn said(field: &Value) -> String {
    tools::text(field).trim_matches(|c: char| c == '\u{feff}' || c.is_whitespace() && c != '\u{85}').to_lowercase()
}

/// The first of these that fits.
fn word_in(name: &str) -> &'static str {
    // One of these alone, at the start.
    let short = ["opus", "sonnet", "haiku", "fable"].iter().any(|m| name.strip_prefix(m).is_some_and(ends));
    // As in o4-mini.
    let o = name.strip_prefix('o').and_then(|rest| rest.strip_prefix(|c: char| c.is_ascii_digit())).is_some_and(ends);
    if has(name, "claude", ends) || short {
        "claude"
    } else if has(name, "muse", ends) {
        "muse"
    } else if has(name, "gpt", |_| true) || has(name, "codex", ends) || o {
        "gpt"
    } else if has(name, "gemini", ends) {
        "gemini"
    } else if has(name, "grok", ends) {
        "grok"
    } else {
        "unknown"
    }
}

/// Whether `word` is somewhere in `name` where a word starts, with a rest that fits.
fn has(name: &str, word: &str, fits: impl Fn(&str) -> bool) -> bool {
    name.match_indices(word).any(|(at, _)| !name[..at].ends_with(in_word) && fits(&name[at + word.len()..]))
}

/// Whether a word ends where this rest begins.
fn ends(rest: &str) -> bool {
    !rest.starts_with(in_word)
}

/// What JavaScript's `\b` takes for a part of a word: no é, but a _.
fn in_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn named(name: &str) -> &'static str {
        model_word(&json!({ "modelName": name }))
    }

    #[test]
    fn which_model_an_agent_says_it_uses_as_one_word() {
        let names = ["claude-opus", "Claude Sonnet 5", "opus-5", "muse-spark", "gpt-6.3-astra", "o4-mini", "gemini-3-pro", "grok-4"];
        assert_eq!(names.map(named), ["claude", "claude", "claude", "muse", "gpt", "gpt", "gemini", "grok"]);
        for (agent, word) in [
            (json!({ "modelName": null, "provider": "anthropic" }), "anthropic-only"),
            (json!({ "modelName": "", "provider": "Anthropic" }), "anthropic-only"),
            (json!({ "modelName": null, "provider": "openai" }), "unknown"),
            (json!({}), "unknown"),
            (json!({ "modelName": "llama-5", "provider": "anthropic" }), "unknown"),
            (json!({ "modelName": "<img src=x>" }), "unknown"),
            (json!({ "modelName": "amusement" }), "unknown"),
            (json!({ "modelName": " \u{feff}", "provider": " anthropic\n" }), "anthropic-only"),
        ] {
            assert_eq!(model_word(&agent), word, "{agent}");
        }
    }

    #[test]
    fn a_word_starts_and_ends_where_javascript_says() {
        for (name, word) in [
            ("my_claude", "unknown"), ("claude_5", "unknown"), ("claude5", "unknown"), ("éclaudeé", "claude"), ("claudes claude", "claude"),
            ("the opus", "unknown"), ("opus5", "unknown"), ("OPUS", "claude"), ("sonnet:5", "claude"), ("haiku", "claude"), ("fable/5", "claude"),
            ("chatgpt", "unknown"), ("gptx", "gpt"), ("x gpt5", "gpt"), ("codex-1", "gpt"), ("codex1", "unknown"),
            ("o4", "gpt"), ("o4x", "unknown"), ("o42", "unknown"), ("an o4", "unknown"), ("o٤", "unknown"),
            ("grok gemini gpt muse claude", "claude"), ("grok gemini gpt muse", "muse"), ("grok gemini gpt", "gpt"), ("grok gemini", "gemini"),
        ] {
            assert_eq!(named(name), word, "{name}");
        }
    }
}
