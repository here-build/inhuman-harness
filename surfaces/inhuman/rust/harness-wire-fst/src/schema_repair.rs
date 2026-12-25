//! Conservative schema-local argument repair, tagged-value coercion, and
//! bounded JSON syntax recovery.
//!
//! Law: only unstringify a string value when the tool schema rejects the string
//! AND the parsed value conforms to the schema. Unknown fields are preserved.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Tool catalog entry used for name resolution and schema-local argument repair.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolDef {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameters: Option<Value>,
}

fn tool_schema<'a>(tools: &'a [ToolDef], tool_name: &str) -> Option<&'a Value> {
    tools
        .iter()
        .find(|t| t.name == tool_name)
        .and_then(|t| t.parameters.as_ref())
}

fn types_of(schema: &Value) -> Vec<&str> {
    match schema.get("type") {
        Some(Value::String(s)) => vec![s.as_str()],
        Some(Value::Array(arr)) => arr.iter().filter_map(|v| v.as_str()).collect(),
        _ => Vec::new(),
    }
}

fn prop_map(schema: &Value) -> Option<&Map<String, Value>> {
    schema.get("properties").and_then(Value::as_object)
}

fn required_set(schema: &Value) -> HashSet<&str> {
    schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

fn prop_schema<'a>(tools: &'a [ToolDef], tool_name: &str, key: &str) -> Option<&'a Value> {
    let schema = tool_schema(tools, tool_name)?;
    prop_map(schema)?.get(key)
}

fn is_leading_zero_number(s: &str) -> bool {
    let bytes = s.as_bytes();
    let rest = match bytes.first() {
        Some(b'+' | b'-') => &bytes[1..],
        _ => bytes,
    };
    rest.len() >= 2 && rest[0] == b'0' && rest[1].is_ascii_digit()
}

fn has_edge_whitespace(s: &str) -> bool {
    s.chars().next().is_some_and(char::is_whitespace)
        || s.chars().next_back().is_some_and(char::is_whitespace)
}

fn parse_strict_number(s: &str, integer_only: bool) -> Option<Value> {
    if s.is_empty() || is_leading_zero_number(s) || has_edge_whitespace(s) {
        return None;
    }
    let parsed: Value = serde_json::from_str(s).ok()?;
    let n = parsed.as_number()?;
    if integer_only {
        if n.is_i64() || n.is_u64() {
            return Some(parsed);
        }
        if let Some(f) = n.as_f64() {
            if f.is_finite() && f.fract() == 0.0 {
                return Some(parsed);
            }
        }
        return None;
    }
    if n.as_f64().is_some_and(f64::is_finite) {
        Some(parsed)
    } else {
        None
    }
}

/// Coerce string values extracted from tagged dialects (`qwen_xml`, `longcat`)
/// using the tool's parameter schema when available.
pub fn coerce_tagged_args(
    tool_name: &str,
    raw: &BTreeMap<String, String>,
    tools: &[ToolDef],
) -> (Value, bool) {
    let mut out = Map::new();
    let mut untyped = !tools.iter().any(|t| t.name == tool_name);

    for (k, v) in raw {
        let Some(sch) = prop_schema(tools, tool_name, k) else {
            let val = match v.as_str() {
                "true" => Value::Bool(true),
                "false" => Value::Bool(false),
                "null" => Value::Null,
                _ => Value::String(v.clone()),
            };
            out.insert(k.clone(), val);
            untyped = true;
            continue;
        };

        let types = types_of(sch);
        if types.contains(&"boolean") {
            match v.as_str() {
                "true" | "True" => {
                    out.insert(k.clone(), Value::Bool(true));
                    continue;
                }
                "false" | "False" => {
                    out.insert(k.clone(), Value::Bool(false));
                    continue;
                }
                _ => {}
            }
        }
        if types.contains(&"null") && matches!(v.as_str(), "null" | "None") {
            out.insert(k.clone(), Value::Null);
            continue;
        }
        if types.contains(&"integer") || types.contains(&"number") {
            let integer_only = types.contains(&"integer") && !types.contains(&"number");
            if let Some(num) = parse_strict_number(v, integer_only) {
                out.insert(k.clone(), num);
                continue;
            }
        }
        // Leave object/array strings intact here; `schema_repair_args` unstringifies
        // them only at schema-rejection sites.
        out.insert(k.clone(), Value::String(v.clone()));
    }

    (Value::Object(out), untyped)
}

fn is_word_byte(b: Option<u8>) -> bool {
    b.is_some_and(|c| c.is_ascii_alphanumeric() || c == b'_')
}

/// Detect lexically unclosed or truncated JSON upfront so conservative repair
/// never turns a truncated call into a seemingly complete call.
pub fn has_unclosed_json(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty() {
        return true;
    }

    let bytes = s.as_bytes();
    let mut stack: Vec<u8> = Vec::new();
    let mut in_string: Option<u8> = None;
    let mut escaped = false;
    let mut last_significant: u8 = 0;
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(quote) = in_string {
            if escaped {
                escaped = false;
                i += 1;
                continue;
            }
            if b == b'\\' {
                escaped = true;
                i += 1;
                continue;
            }
            if b == quote {
                if quote == b'\''
                    && is_word_byte(i.checked_sub(1).and_then(|p| bytes.get(p).copied()))
                    && is_word_byte(bytes.get(i + 1).copied())
                {
                    i += 1;
                    continue;
                }
                in_string = None;
            }
            i += 1;
            continue;
        }

        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'/') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            let mut closed = false;
            while i + 1 < bytes.len() {
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return true;
            }
            continue;
        }

        last_significant = b;
        if b == b'"' || b == b'\'' {
            in_string = Some(b);
            i += 1;
            continue;
        }
        if b == b'{' || b == b'[' {
            stack.push(b);
            i += 1;
            continue;
        }
        if b == b'}' || b == b']' {
            let expected = if b == b'}' { b'{' } else { b'[' };
            if let Some(&top) = stack.last() {
                if top != expected {
                    return true;
                }
                stack.pop();
            }
            i += 1;
            continue;
        }
        i += 1;
    }

    in_string.is_some()
        || !stack.is_empty()
        || matches!(last_significant, b',' | b':' | b'+')
}

/// Conservatively recover common near-JSON defects (single-quoted strings,
/// trailing commas, `//` and `/* */` comments, Python `True`/`False`/`None`,
/// and unquoted object keys) without inventing missing closing delimiters.
fn repair_json_syntax(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len() + 16);
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];

        // Double-quoted string: copy verbatim, preserving escapes.
        if b == b'"' {
            out.push('"');
            i += 1;
            let mut escaped = false;
            while i < bytes.len() {
                let ch = raw[i..].chars().next().expect("valid utf-8 boundary");
                out.push(ch);
                i += ch.len_utf8();
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    break;
                }
            }
            continue;
        }

        // Single-quoted string: convert to double-quoted string, preserving contractions.
        if b == b'\'' {
            out.push('"');
            i += 1;
            let mut escaped = false;
            while i < bytes.len() {
                let ch = raw[i..].chars().next().expect("valid utf-8 boundary");
                if escaped {
                    if ch == '\'' {
                        out.push('\'');
                    } else {
                        out.push('\\');
                        out.push(ch);
                    }
                    escaped = false;
                    i += ch.len_utf8();
                    continue;
                }
                if ch == '\\' {
                    escaped = true;
                    i += 1;
                    continue;
                }
                if ch == '\'' {
                    let prev = i.checked_sub(1).and_then(|p| bytes.get(p).copied());
                    let next = bytes.get(i + 1).copied();
                    if is_word_byte(prev) && is_word_byte(next) {
                        out.push('\'');
                        i += 1;
                        continue;
                    }
                    i += 1;
                    break;
                }
                if ch == '"' {
                    out.push_str("\\\"");
                } else {
                    out.push(ch);
                }
                i += ch.len_utf8();
            }
            out.push('"');
            continue;
        }

        // Line comment.
        if b == b'/' && bytes.get(i + 1) == Some(&b'/') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        // Block comment.
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            while i + 1 < bytes.len() {
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    break;
                }
                i += 1;
            }
            continue;
        }

        // Trailing comma before `}` or `]`.
        if b == b',' {
            let mut j = i + 1;
            while j < bytes.len() {
                if bytes[j].is_ascii_whitespace() {
                    j += 1;
                } else if bytes[j] == b'/' && bytes.get(j + 1) == Some(&b'/') {
                    j += 2;
                    while j < bytes.len() && bytes[j] != b'\n' {
                        j += 1;
                    }
                } else if bytes[j] == b'/' && bytes.get(j + 1) == Some(&b'*') {
                    j += 2;
                    while j + 1 < bytes.len() && !(bytes[j] == b'*' && bytes[j + 1] == b'/') {
                        j += 1;
                    }
                    if j + 1 < bytes.len() {
                        j += 2;
                    }
                } else {
                    break;
                }
            }
            if matches!(bytes.get(j), Some(b'}' | b']')) {
                i += 1;
                continue;
            }
            out.push(',');
            i += 1;
            continue;
        }

        // Bare identifier: unquoted object key (followed by `:`) or Python literal.
        if b.is_ascii_alphabetic() || b == b'_' || b == b'$' {
            let start = i;
            i += 1;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'_' | b'$' | b'-'))
            {
                i += 1;
            }
            let ident = &raw[start..i];
            let mut j = i;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if bytes.get(j) == Some(&b':') {
                out.push('"');
                out.push_str(ident);
                out.push('"');
            } else {
                match ident {
                    "True" => out.push_str("true"),
                    "False" => out.push_str("false"),
                    "None" => out.push_str("null"),
                    _ => out.push_str(ident),
                }
            }
            continue;
        }

        let ch = raw[i..].chars().next().expect("valid utf-8 boundary");
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

/// Parse JSON, falling back to conservative syntax recovery only when strict
/// parsing fails and the input is lexically closed.
pub fn repair_and_parse_json(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || has_unclosed_json(trimmed) {
        return None;
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        return Some(val);
    }
    let repaired = repair_json_syntax(trimmed);
    if has_unclosed_json(&repaired) {
        return None;
    }
    serde_json::from_str::<Value>(&repaired).ok()
}

fn unwrap_json_value(raw: &str, max_string_depth: usize) -> Option<Value> {
    let mut cur = repair_and_parse_json(raw)?;
    for _ in 0..max_string_depth {
        let Some(inner) = cur.as_str() else {
            break;
        };
        let next = repair_and_parse_json(inner)?;
        if next == cur {
            break;
        }
        cur = next;
    }
    Some(cur)
}

/// Parse a JSON tool-call envelope `{"name": "...", "arguments": ...}`.
pub fn parse_json_args_body(body_json: &str) -> Option<(String, Value)> {
    let parsed = unwrap_json_value(body_json, 2)?;
    let obj = parsed.as_object()?;
    let name = obj.get("name").and_then(Value::as_str)?.trim().to_string();
    if name.is_empty() {
        return None;
    }

    let raw_args = obj
        .get("arguments")
        .or_else(|| obj.get("parameters"))
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()));

    let args = match raw_args {
        Value::String(s) => {
            let unwrapped = unwrap_json_value(&s, 2)?;
            if unwrapped.is_object() || unwrapped.is_array() {
                unwrapped
            } else {
                return None;
            }
        }
        Value::Object(_) | Value::Array(_) => raw_args,
        _ => return None,
    };

    Some((name, args))
}

/// Lightweight JSON Schema conformance check for conservative repair decisions.
pub fn conforms(value: &Value, schema: &Value) -> bool {
    let types = types_of(schema);
    if types.is_empty() {
        if let Some(branches) = schema
            .get("anyOf")
            .or_else(|| schema.get("oneOf"))
            .and_then(Value::as_array)
        {
            return branches.iter().any(|b| conforms(value, b));
        }
        return true;
    }

    for t in types {
        match t {
            "string" if value.is_string() => return true,
            "number" if value.as_f64().is_some_and(f64::is_finite) => return true,
            "integer" => {
                if let Some(n) = value.as_number() {
                    if n.is_i64()
                        || n.is_u64()
                        || n.as_f64().is_some_and(|f| f.is_finite() && f.fract() == 0.0)
                    {
                        return true;
                    }
                }
            }
            "boolean" if value.is_boolean() => return true,
            "null" if value.is_null() => return true,
            "array" => {
                if let Some(arr) = value.as_array() {
                    if let Some(item_sch) = schema.get("items").filter(|v| v.is_object()) {
                        if types_of(item_sch).contains(&"string") {
                            return arr.iter().all(Value::is_string);
                        }
                    }
                    return true;
                }
            }
            "object" if value.is_object() => return true,
            _ => {}
        }
    }
    false
}

fn schema_wants_non_string_type(schema: &Value) -> bool {
    let types = types_of(schema);
    if types
        .iter()
        .any(|t| matches!(*t, "object" | "array" | "number" | "integer" | "boolean"))
    {
        return true;
    }
    schema
        .get("anyOf")
        .or_else(|| schema.get("oneOf"))
        .and_then(Value::as_array)
        .is_some_and(|branches| branches.iter().any(schema_wants_non_string_type))
}

/// Unstringify a JSON-encoded string value ONLY when the schema rejects strings
/// AND the parsed value conforms to the schema.
pub fn maybe_unstringify_json(value: &Value, expected: &Value) -> Value {
    let Some(s) = value.as_str() else {
        return value.clone();
    };
    if !schema_wants_non_string_type(expected) || conforms(value, expected) {
        return value.clone();
    }

    let types = types_of(expected);
    if (types.contains(&"integer") || types.contains(&"number")) && !types.contains(&"object") && !types.contains(&"array") {
        let integer_only = types.contains(&"integer") && !types.contains(&"number");
        if let Some(num) = parse_strict_number(s, integer_only) {
            if conforms(&num, expected) {
                return num;
            }
        }
    }

    if let Ok(parsed) = serde_json::from_str::<Value>(s) {
        if conforms(&parsed, expected) {
            return parsed;
        }
    }
    value.clone()
}

fn wrap_bare_string_array(value: Value, schema: &Value) -> Value {
    if !value.is_string() {
        return value;
    }
    if !types_of(schema).contains(&"array") || conforms(&value, schema) {
        return value;
    }
    match schema.get("items") {
        Some(item_sch) if item_sch.is_object() => {
            let item_types = types_of(item_sch);
            if item_types.is_empty() || item_types.contains(&"string") {
                Value::Array(vec![value])
            } else {
                value
            }
        }
        None => Value::Array(vec![value]),
        _ => value,
    }
}

/// Apply conservative schema-local repair to a tool's arguments object.
/// Unknown fields are preserved untouched; no-op when tool has no schema.
pub fn schema_repair_args(tool_name: &str, args: Value, tools: &[ToolDef]) -> Value {
    let Some(schema) = tool_schema(tools, tool_name) else {
        return args;
    };

    let obj = match args {
        Value::Object(m) => m,
        Value::String(s) => {
            let props = prop_map(schema);
            let req = required_set(schema);
            let target_key = if req.len() == 1 {
                req.into_iter().next().map(str::to_string)
            } else if props.is_some_and(|p| p.len() == 1) {
                props.and_then(|p| p.keys().next().cloned())
            } else {
                None
            };
            if let Some(key) = target_key {
                if props
                    .and_then(|p| p.get(&key))
                    .is_some_and(|ps| types_of(ps).contains(&"string"))
                {
                    let mut m = Map::new();
                    m.insert(key, Value::String(s));
                    m
                } else {
                    return Value::String(s);
                }
            } else {
                return Value::String(s);
            }
        }
        other => return other,
    };

    let req = required_set(schema);
    let props = prop_map(schema);

    // 1. Drop null on optional properties.
    let mut repaired = Map::with_capacity(obj.len());
    for (k, v) in obj {
        if v.is_null() && !req.contains(k.as_str()) {
            continue;
        }
        if let Some(ps) = props.and_then(|p| p.get(&k)) {
            // 2. Unstringify at failure sites only.
            let val = maybe_unstringify_json(&v, ps);
            // 3. Wrap bare non-JSON string as single-element array.
            let val = wrap_bare_string_array(val, ps);
            // 4. Re-stringify object/array when schema expects string.
            let val = if types_of(ps).contains(&"string")
                && !types_of(ps).contains(&"object")
                && !types_of(ps).contains(&"array")
                && (val.is_object() || val.is_array())
            {
                Value::String(serde_json::to_string(&val).unwrap_or_default())
            } else {
                val
            };
            repaired.insert(k, val);
        } else {
            // Preserve unknown fields cleanly.
            repaired.insert(k, v);
        }
    }

    Value::Object(repaired)
}

/// True when `args` is missing any key listed in the tool schema's `required`.
pub fn is_missing_required(tool_name: &str, args: &Value, tools: &[ToolDef]) -> bool {
    let Some(schema) = tool_schema(tools, tool_name) else {
        return false;
    };
    let req = required_set(schema);
    if req.is_empty() {
        return false;
    }
    let Some(obj) = args.as_object() else {
        return true;
    };
    req.iter().any(|k| !obj.contains_key(*k))
}
