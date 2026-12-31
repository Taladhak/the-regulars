//! Reading JSON the way JavaScript does. serde_json refuses a whole answer
//! for half an emoji (`\ud83d` alone, which JavaScript writes when a text is
//! cut in the middle of one) or for deep nesting, even in a part nobody reads.

use serde_json::Value;

const DEEPEST: usize = 100;

/// Half an emoji becomes the replacement character, and what is nested deeper
/// than anything this app reads becomes null.
pub fn read(text: &str) -> Result<Value, String> {
    serde_json::from_str(&tidy(text)).map_err(|e| e.to_string())
}

/// A whole number, also when it is written `1.0`.
pub fn whole(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| value.as_f64().filter(|f| f.fract() == 0.0 && f.abs() < 9e15).map(|f| f as i64))
}

fn tidy(text: &str) -> std::borrow::Cow<'_, str> {
    let nested = text.bytes().filter(|b| matches!(b, b'[' | b'{')).count() > DEEPEST;
    if !nested && !text.contains("\\u") {
        return text.into();
    }
    let bytes = text.as_bytes();
    let unit = |at: usize| -> Option<u32> {
        (bytes.get(at) == Some(&b'\\') && bytes.get(at + 1) == Some(&b'u')).then_some(())?;
        text.get(at + 2..at + 6).filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit())).and_then(|h| u32::from_str_radix(h, 16).ok())
    };
    let mut out = String::with_capacity(text.len());
    let (mut at, mut from, mut depth, mut quoted) = (0, 0, 0usize, false);
    // Everything from `from` up to `at` is still to be copied, unless it is too deep.
    while at < bytes.len() {
        let b = bytes[at];
        if quoted {
            match b {
                b'"' => quoted = false,
                b'\\' => {
                    match unit(at) {
                        Some(0xD800..=0xDBFF) if matches!(unit(at + 6), Some(0xDC00..=0xDFFF)) => at += 11,
                        Some(0xD800..=0xDFFF) => {
                            if depth <= DEEPEST {
                                out.push_str(&text[from..at]);
                                out.push_str("\\ufffd");
                            }
                            at += 5;
                            from = at + 1;
                        }
                        // Skip the escaped character, so that \" does not end the text.
                        _ => at += 1,
                    }
                }
                _ => {}
            }
        } else {
            match b {
                b'"' => quoted = true,
                b'[' | b'{' => {
                    depth += 1;
                    if depth == DEEPEST + 1 {
                        out.push_str(&text[from..at]);
                    }
                }
                b']' | b'}' => {
                    if depth == DEEPEST + 1 {
                        out.push_str("null");
                        from = at + 1;
                    }
                    depth = depth.saturating_sub(1);
                }
                _ => {}
            }
        }
        at += 1;
    }
    if depth <= DEEPEST {
        out.push_str(text.get(from..).unwrap_or(""));
    }
    out.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn half_an_emoji_spoils_nothing_else() {
        assert_eq!(read(r#"{"a":"hi \ud83d","b":1}"#).unwrap(), json!({"a": "hi \u{fffd}", "b": 1}));
        assert_eq!(read(r#"["\ude00x","\ud83d\ud83d\ude00","\ud83dé"]"#).unwrap(), json!(["\u{fffd}x", "\u{fffd}😀", "\u{fffd}é"]));
        // Whole ones, other escapes and a backslash before a u stay as they are.
        assert_eq!(read(r#"["\ud83d\ude00","\u00e9\n\"","\\ud83d","\\\\\"[","é[{"]"#).unwrap(), json!(["😀", "é\n\"", "\\ud83d", "\\\\\"[", "é[{"]));
    }

    #[test]
    fn deep_parts_become_null_and_the_rest_stays() {
        let deep = |n: usize| format!(r#"[{{"x":{}"]"{},"y":"\ud83d"}},2]"#, "[".repeat(n), "]".repeat(n));
        for n in [1, 97, 98, 99, 100, 200, 5000] {
            let v = read(&deep(n)).unwrap_or_else(|e| panic!("{n}: {e}"));
            assert_eq!((&v[0]["y"], &v[1]), (&json!("\u{fffd}"), &json!(2)), "{n}");
        }
        let wide = format!("[{}]", vec!["[1]"; 500].join(","));
        assert_eq!(read(&wide).unwrap().as_array().unwrap().len(), 500);
    }

    #[test]
    fn what_is_not_json_is_an_error() {
        for bad in ["", "[", "{\"a\":}", "\"\\u12", "[\"\\ud83d", "nope", "[1]]", &"[".repeat(300), &"]".repeat(300)] {
            assert!(read(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn whole_numbers() {
        let v = read("[1, 1.0, 1.5, \"1\", 1e30, null, -2]").unwrap();
        let got: Vec<_> = v.as_array().unwrap().iter().map(whole).collect();
        assert_eq!(got, [Some(1), Some(1), None, None, None, None, Some(-2)]);
    }
}
