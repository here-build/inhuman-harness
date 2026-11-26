//! Adapter mapping `crossterm` terminal events to TypeScript `DecodedKeyEvent` wire frames,
//! preserving ЙЦУКЕН Latin chord folding for Russian keyboard layouts and CRLF paste normalization.

use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct WireKeyEvent {
    pub key: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ctrl: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub alt: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub shift: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub meta: bool,
}

impl WireKeyEvent {
    pub fn bare(key: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            ctrl: false,
            alt: false,
            shift: false,
            meta: false,
        }
    }

    pub fn mods(key: impl Into<String>, shift: bool, alt: bool, ctrl: bool, meta: bool) -> Self {
        Self {
            key: key.into(),
            ctrl,
            alt,
            shift,
            meta,
        }
    }
}

#[derive(Serialize)]
pub struct InputEventsFrame<'a> {
    pub kind: &'static str,
    pub events: &'a [WireKeyEvent],
}

/// Normalizes CRLF / standalone CR line endings in pasted text into `\n`.
pub fn normalize_paste(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Checks whether physical Latin folding for non-Latin chords is enabled (`QD_NO_LAYOUT_TABLE` unset).
pub fn layout_table_enabled() -> bool {
    !matches!(std::env::var("QD_NO_LAYOUT_TABLE").ok().as_deref(), Some("1" | "true"))
}

/// Physical Latin key under the same finger on a ЙЦУКЕН layout.
fn layout_latin(ch: char) -> Option<char> {
    Some(match ch {
        '\u{0439}' | '\u{0419}' => 'q',
        '\u{0446}' | '\u{0426}' => 'w',
        '\u{0443}' | '\u{0423}' => 'e',
        '\u{043a}' | '\u{041a}' => 'r',
        '\u{0435}' | '\u{0415}' => 't',
        '\u{043d}' | '\u{041d}' => 'y',
        '\u{0433}' | '\u{0413}' => 'u',
        '\u{0448}' | '\u{0428}' => 'i',
        '\u{0449}' | '\u{0429}' => 'o',
        '\u{0437}' | '\u{0417}' => 'p',
        '\u{0445}' | '\u{0425}' => '[',
        '\u{044a}' | '\u{042a}' => ']',
        '\u{0444}' | '\u{0424}' => 'a',
        '\u{044b}' | '\u{042b}' => 's',
        '\u{0432}' | '\u{0412}' => 'd',
        '\u{0430}' | '\u{0410}' => 'f',
        '\u{043f}' | '\u{041f}' => 'g',
        '\u{0440}' | '\u{0420}' => 'h',
        '\u{043e}' | '\u{041e}' => 'j',
        '\u{043b}' | '\u{041b}' => 'k',
        '\u{0434}' | '\u{0414}' => 'l',
        '\u{0436}' | '\u{0416}' => ';',
        '\u{044d}' | '\u{042d}' => '\'',
        '\u{044f}' | '\u{042f}' => 'z',
        '\u{0447}' | '\u{0427}' => 'x',
        '\u{0441}' | '\u{0421}' => 'c',
        '\u{043c}' | '\u{041c}' => 'v',
        '\u{0438}' | '\u{0418}' => 'b',
        '\u{0442}' | '\u{0422}' => 'n',
        '\u{044c}' | '\u{042c}' => 'm',
        '\u{0431}' | '\u{0411}' => ',',
        '\u{044e}' | '\u{042e}' => '.',
        '\u{0451}' | '\u{0401}' => '`',
        _ => return None,
    })
}

/// Folds modified Cyrillic characters (e.g. `Ctrl+с`) to the physical Latin key (`Ctrl+c`)
/// when `layout_enabled` is true.
pub fn normalize_cyrillic_chord(mut event: KeyEvent, layout_enabled: bool) -> KeyEvent {
    if !layout_enabled {
        return event;
    }
    let has_chord_mod = event
        .modifiers
        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER);
    if has_chord_mod {
        if let KeyCode::Char(ch) = event.code {
            if let Some(latin) = layout_latin(ch) {
                event.code = KeyCode::Char(latin);
            }
        }
    }
    event
}

pub fn is_ctrl_c(event: &KeyEvent) -> bool {
    matches!(event.kind, KeyEventKind::Press | KeyEventKind::Repeat)
        && event.modifiers.contains(KeyModifiers::CONTROL)
        && !event.modifiers.intersects(KeyModifiers::ALT | KeyModifiers::SUPER)
        && matches!(event.code, KeyCode::Char('c' | 'C'))
}

/// Maps a crossterm `KeyEvent` to a `WireKeyEvent`.
pub fn key_event_to_wire(
    raw_event: KeyEvent,
    layout_enabled: bool,
    read_clipboard: impl FnOnce() -> Option<String>,
) -> Option<WireKeyEvent> {
    if matches!(raw_event.kind, KeyEventKind::Release) {
        return None;
    }
    let event = normalize_cyrillic_chord(raw_event, layout_enabled);
    let mods = event.modifiers;
    let shift = mods.contains(KeyModifiers::SHIFT);
    let alt = mods.contains(KeyModifiers::ALT);
    let ctrl = mods.contains(KeyModifiers::CONTROL);
    let meta = mods.contains(KeyModifiers::SUPER);

    match event.code {
        KeyCode::Enter => Some(WireKeyEvent::mods("Enter", shift, alt, ctrl, meta)),
        KeyCode::Tab => Some(WireKeyEvent::mods("Tab", shift, alt, ctrl, meta)),
        KeyCode::BackTab => Some(WireKeyEvent::mods("Tab", true, alt, ctrl, meta)),
        KeyCode::Esc => Some(WireKeyEvent::mods("Escape", shift, alt, ctrl, meta)),
        KeyCode::Backspace => Some(WireKeyEvent::mods("Backspace", shift, alt, ctrl, meta)),
        KeyCode::Delete => Some(WireKeyEvent::mods("Delete", shift, alt, ctrl, meta)),
        KeyCode::Up => Some(WireKeyEvent::mods("ArrowUp", shift, alt, ctrl, meta)),
        KeyCode::Down => Some(WireKeyEvent::mods("ArrowDown", shift, alt, ctrl, meta)),
        KeyCode::Left => Some(WireKeyEvent::mods("ArrowLeft", shift, alt, ctrl, meta)),
        KeyCode::Right => Some(WireKeyEvent::mods("ArrowRight", shift, alt, ctrl, meta)),
        KeyCode::Home => Some(WireKeyEvent::mods("Home", shift, alt, ctrl, meta)),
        KeyCode::End => Some(WireKeyEvent::mods("End", shift, alt, ctrl, meta)),
        KeyCode::PageUp => Some(WireKeyEvent::mods("PageUp", shift, alt, ctrl, meta)),
        KeyCode::PageDown => Some(WireKeyEvent::mods("PageDown", shift, alt, ctrl, meta)),
        KeyCode::F(n) => Some(WireKeyEvent::mods(format!("F{n}"), shift, alt, ctrl, meta)),
        KeyCode::Char(ch) => {
            if ctrl && !alt && !meta && ch.eq_ignore_ascii_case(&'u') && !shift {
                return Some(WireKeyEvent::bare("KillLineStart"));
            }
            if ctrl && !alt && !meta && ch.eq_ignore_ascii_case(&'k') && !shift {
                return Some(WireKeyEvent::bare("KillLineEnd"));
            }
            if ctrl && !alt && !meta && ch.eq_ignore_ascii_case(&'a') && !shift {
                return Some(WireKeyEvent::bare("SelectAll"));
            }
            if ctrl && !alt && !meta && ch.eq_ignore_ascii_case(&'z') {
                return Some(WireKeyEvent::bare(if shift { "Redo" } else { "Undo" }));
            }
            if ctrl && !alt && !meta && ch.eq_ignore_ascii_case(&'y') && !shift {
                return Some(WireKeyEvent::bare("Redo"));
            }
            if ctrl && !alt && !meta && ch.eq_ignore_ascii_case(&'v') && !shift {
                let raw = read_clipboard()?;
                let text = normalize_paste(&raw);
                if text.is_empty() {
                    return None;
                }
                let encoded = serde_json::to_string(&text).ok()?;
                return Some(WireKeyEvent::bare(format!("Paste:{encoded}")));
            }
            if ctrl || alt || meta {
                let key = ch.to_lowercase().collect::<String>();
                Some(WireKeyEvent::mods(key, shift, alt, ctrl, meta))
            } else {
                Some(WireKeyEvent::bare(ch.to_string()))
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_cyrillic_chords_and_respects_layout_flag() {
        let ctrl_s = KeyEvent::new(KeyCode::Char('с'), KeyModifiers::CONTROL);
        assert!(is_ctrl_c(&normalize_cyrillic_chord(ctrl_s, true)));
        assert!(!is_ctrl_c(&normalize_cyrillic_chord(ctrl_s, false)));

        let ctrl_v = KeyEvent::new(KeyCode::Char('м'), KeyModifiers::CONTROL);
        let mapped = key_event_to_wire(ctrl_v, true, || Some("hi\r\nthere".to_string()));
        assert_eq!(mapped, Some(WireKeyEvent::bare("Paste:\"hi\\nthere\"")));

        let unmapped = key_event_to_wire(ctrl_v, false, || Some("hi".to_string()));
        assert_eq!(
            unmapped,
            Some(WireKeyEvent::mods("м", false, false, true, false))
        );
    }

    #[test]
    fn filters_release_events_and_forwards_mods() {
        let mut release = KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE);
        release.kind = KeyEventKind::Release;
        assert_eq!(key_event_to_wire(release, true, || None), None);

        let backtab = KeyEvent::new(KeyCode::BackTab, KeyModifiers::SHIFT);
        assert_eq!(
            key_event_to_wire(backtab, true, || None),
            Some(WireKeyEvent::mods("Tab", true, false, false, false))
        );

        let alt_left = KeyEvent::new(KeyCode::Left, KeyModifiers::ALT | KeyModifiers::SHIFT);
        assert_eq!(
            key_event_to_wire(alt_left, true, || None),
            Some(WireKeyEvent::mods("ArrowLeft", true, true, false, false))
        );

        let ctrl_o = KeyEvent::new(KeyCode::Char('o'), KeyModifiers::CONTROL);
        assert_eq!(
            key_event_to_wire(ctrl_o, true, || None),
            Some(WireKeyEvent::mods("o", false, false, true, false))
        );
    }

    #[test]
    fn normalizes_paste_line_endings() {
        assert_eq!(normalize_paste("a\r\nb\rc\n"), "a\nb\nc\n");
    }
}
