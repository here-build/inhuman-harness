use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError, RwLock};

use crate::Error;
use crate::regex::RegexStore;
use crate::registry::{AssetSource, PLAINTEXT_NAMES, Registry, RegistryBuilder, ThemeColors};
use crate::scope::ScopeListId;
use crate::token::{
    Diagnostic, DiagnosticKind, ScopeTable, ThemeSlot, ThemedLine, ThemedToken, TokenStyle,
    TokensResult,
};
use crate::tokenizer::{Resolver, Session, TokenizeOptions, split_lines};

const DEFAULT_RETIRE_SCOPE_LISTS: usize = 1 << 16;

/// Options for one `code_to_tokens` call.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CodeToTokensOptions {
    /// Language name or alias; matched case-insensitively.
    pub lang: String,
    /// Theme name; ignored by `code_to_tokens_multi`.
    pub theme: String,
    /// Fill `TokensResult::scopes` with the scope names of every token.
    pub include_scopes: bool,
    /// Overrides the highlighter's maximum line length; `Some(0)` disables the guard.
    pub max_line_length: Option<usize>,
}

impl CodeToTokensOptions {
    pub fn new(lang: &str, theme: &str) -> Self {
        Self {
            lang: lang.to_owned(),
            theme: theme.to_owned(),
            ..Self::default()
        }
    }
}

/// Configures a `Highlighter`.
#[derive(Debug, Clone)]
pub struct HighlighterBuilder {
    registry: RegistryBuilder,
    max_line_length: Option<usize>,
    retire_scope_lists: usize,
}

impl HighlighterBuilder {
    pub fn new(source: AssetSource) -> Self {
        Self {
            registry: RegistryBuilder::new(source),
            max_line_length: None,
            retire_scope_lists: DEFAULT_RETIRE_SCOPE_LISTS,
        }
    }

    /// Loads grammars and themes from `root/grammars` and `root/themes`.
    pub fn from_dir(root: impl Into<PathBuf>) -> Self {
        Self::new(AssetSource::Dir(root.into()))
    }

    #[cfg(feature = "embedded-assets")]
    pub fn embedded() -> Self {
        Self::new(AssetSource::Embedded)
    }

    pub fn without_bundled_assets() -> Self {
        Self::new(AssetSource::None)
    }

    pub fn grammar(mut self, name: &str, json: impl Into<Arc<[u8]>>) -> Result<Self, Error> {
        self.registry = self.registry.grammar(name, json)?;
        Ok(self)
    }

    pub fn theme(mut self, name: &str, json: impl Into<Arc<[u8]>>) -> Result<Self, Error> {
        self.registry = self.registry.theme(name, json)?;
        Ok(self)
    }

    pub fn alias(mut self, alias: &str, target: &str) -> Self {
        self.registry = self.registry.alias(alias, target);
        self
    }

    pub fn extension(mut self, ext: &str, lang: &str) -> Self {
        self.registry = self.registry.extension(ext, lang);
        self
    }

    pub fn filename(mut self, filename: &str, lang: &str) -> Self {
        self.registry = self.registry.filename(filename, lang);
        self
    }

    /// Lines longer than this many bytes are emitted unstyled with a diagnostic.
    pub fn max_line_length(mut self, bytes: Option<usize>) -> Self {
        self.max_line_length = bytes;
        self
    }

    /// A pooled session that has interned more scope stacks than this is dropped
    /// instead of reused.
    pub fn session_retire_scope_lists(mut self, lists: usize) -> Self {
        self.retire_scope_lists = lists;
        self
    }

    pub fn build(self) -> Result<Highlighter, Error> {
        Ok(Highlighter {
            registry: RwLock::new(Arc::new(self.registry.build()?)),
            max_line_length: self.max_line_length,
            retire_scope_lists: self.retire_scope_lists,
            pool: Mutex::new(HashMap::new()),
            regexes: Arc::new(RegexStore::default()),
        })
    }
}

/// The batteries-included entry point: resolves languages and themes, tokenizes, and
/// styles. Safe to share across threads; warm sessions are pooled per grammar.
///
/// The registry behind it is an immutable snapshot swapped as a whole by the
/// `load_*` and `register_*` methods, so reads never take a lock for long and a
/// `Session` keeps the snapshot it was created from.
pub struct Highlighter {
    registry: RwLock<Arc<Registry>>,
    max_line_length: Option<usize>,
    retire_scope_lists: usize,
    pool: Mutex<HashMap<String, Vec<Session>>>,
    /// Compiled patterns shared by all sessions. Keyed by pattern source, so it stays
    /// valid when the registry is swapped.
    regexes: Arc<RegexStore>,
}

impl std::fmt::Debug for Highlighter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Highlighter")
            .field("registry", &self.registry())
            .field("max_line_length", &self.max_line_length)
            .finish()
    }
}

impl Highlighter {
    /// A highlighter over the embedded grammars and themes.
    #[cfg(feature = "embedded-assets")]
    pub fn new() -> Result<Self, Error> {
        HighlighterBuilder::embedded().build()
    }

    #[cfg(feature = "embedded-assets")]
    pub fn builder() -> HighlighterBuilder {
        HighlighterBuilder::embedded()
    }

    /// The current registry snapshot.
    pub fn registry(&self) -> Arc<Registry> {
        Arc::clone(&self.registry.read().unwrap_or_else(PoisonError::into_inner))
    }

    /// Every registered grammar name, sorted.
    pub fn languages(&self) -> Vec<String> {
        self.registry().languages().map(str::to_owned).collect()
    }

    /// Every registered theme name, sorted.
    pub fn themes(&self) -> Vec<String> {
        self.registry().themes().map(str::to_owned).collect()
    }

    /// The grammars parsed so far, sorted; grows as languages are highlighted.
    pub fn loaded_languages(&self) -> Vec<String> {
        self.registry().loaded_languages()
    }

    /// The themes parsed so far, sorted.
    pub fn loaded_themes(&self) -> Vec<String> {
        self.registry().loaded_themes()
    }

    pub fn detect_language(&self, filename: &str) -> Option<String> {
        self.registry()
            .detect_by_filename(filename)
            .map(str::to_owned)
    }

    pub fn detect_language_by_first_line(&self, line: &str) -> Option<String> {
        self.registry()
            .detect_by_first_line(line)
            .map(str::to_owned)
    }

    /// The theme's colours.
    pub fn theme_colors(&self, name: &str) -> Result<ThemeColors, Error> {
        let theme = self.registry().theme(name)?;
        Ok(ThemeColors::from_theme(&theme))
    }

    /// Parses `json` and registers it as grammar `name`, replacing a grammar of that
    /// name. Pooled sessions are dropped so every later call sees the new registry.
    pub fn load_language(&self, name: &str, json: impl Into<Arc<[u8]>>) -> Result<(), Error> {
        self.update(|r| r.with_grammar(name, json))
    }

    /// Parses `json` and registers it as theme `name`, replacing a theme of that name.
    pub fn load_theme(&self, name: &str, json: impl Into<Arc<[u8]>>) -> Result<(), Error> {
        self.update(|r| r.with_theme(name, json))
    }

    pub fn register_alias(&self, alias: &str, target: &str) {
        let _ = self.update(|r| Ok(r.with_alias(alias, target)));
    }

    /// Maps a file extension (without the dot) to a grammar name.
    pub fn register_extension(&self, ext: &str, lang: &str) {
        let _ = self.update(|r| Ok(r.with_extension(ext, lang)));
    }

    /// Maps an exact file name to a grammar name.
    pub fn register_filename(&self, filename: &str, lang: &str) {
        let _ = self.update(|r| Ok(r.with_filename(filename, lang)));
    }

    fn update(&self, f: impl FnOnce(&Registry) -> Result<Registry, Error>) -> Result<(), Error> {
        let mut registry = self
            .registry
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        let next = f(&registry)?;
        *registry = Arc::new(next);
        drop(registry);
        self.pool
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
        Ok(())
    }

    /// Tokenizes `code` and styles it with one theme. An unknown language yields
    /// plain text with an `UnknownLanguage` diagnostic; an unknown theme is an error.
    pub fn code_to_tokens(
        &self,
        code: &str,
        options: &CodeToTokensOptions,
    ) -> Result<TokensResult, Error> {
        let registry = self.registry();
        let theme = registry.theme(&options.theme)?;
        let slots = vec![ThemeSlot {
            key: options.theme.clone(),
            theme,
        }];
        self.highlight(&registry, code, options, slots)
    }

    /// Tokenizes once and styles with every theme in `themes` (key to theme name).
    /// Keys are sorted; the first is the default theme. `options.theme` is ignored.
    pub fn code_to_tokens_multi(
        &self,
        code: &str,
        themes: &BTreeMap<String, String>,
        options: &CodeToTokensOptions,
    ) -> Result<TokensResult, Error> {
        if themes.is_empty() {
            return Err(Error::ThemeNotFound("no themes given".to_owned()));
        }
        let registry = self.registry();
        let mut slots = Vec::with_capacity(themes.len());
        for (key, name) in themes {
            slots.push(ThemeSlot {
                key: key.clone(),
                theme: registry.theme(name)?,
            });
        }
        self.highlight(&registry, code, options, slots)
    }

    /// A fresh session for `lang`, for incremental per-line tokenization. The caller
    /// owns it; it is not pooled, and it keeps the registry snapshot of this moment.
    pub fn session(&self, lang: &str) -> Result<Session, Error> {
        let lang = lang.to_ascii_lowercase();
        let registry = self.registry();
        let grammar = registry.grammar(&lang)?;
        Ok(Session::with_store(
            grammar,
            resolver(&registry),
            Arc::clone(&self.regexes),
        ))
    }

    fn tokenize_options(&self, options: &CodeToTokensOptions) -> TokenizeOptions {
        TokenizeOptions {
            max_line_length: match options.max_line_length {
                Some(0) => None,
                Some(n) => Some(n),
                None => self.max_line_length,
            },
        }
    }

    fn highlight(
        &self,
        registry: &Arc<Registry>,
        code: &str,
        options: &CodeToTokensOptions,
        slots: Vec<ThemeSlot>,
    ) -> Result<TokensResult, Error> {
        let lang = options.lang.to_ascii_lowercase();
        if PLAINTEXT_NAMES.contains(&lang.as_str()) {
            return Ok(plaintext(code, slots, options.include_scopes, false));
        }
        let Some(name) = registry.resolve_language(&lang) else {
            return Ok(plaintext(code, slots, options.include_scopes, true));
        };
        let name = name.to_owned();
        let grammar = registry.grammar(&name)?;

        let mut session = self.checkout(&name).unwrap_or_else(|| {
            Session::with_store(grammar, resolver(registry), Arc::clone(&self.regexes))
        });
        let result = session.themed(
            code,
            self.tokenize_options(options),
            slots,
            options.include_scopes,
        );
        self.checkin(name, session);
        Ok(result)
    }

    fn checkout(&self, name: &str) -> Option<Session> {
        let mut pool = self.pool.lock().unwrap_or_else(PoisonError::into_inner);
        pool.get_mut(name).and_then(Vec::pop)
    }

    fn checkin(&self, name: String, session: Session) {
        if session.footprint().scope_lists > self.retire_scope_lists {
            return;
        }
        let mut pool = self.pool.lock().unwrap_or_else(PoisonError::into_inner);
        pool.entry(name).or_default().push(session);
    }

    #[cfg(test)]
    fn pooled(&self, name: &str) -> usize {
        let pool = self.pool.lock().unwrap_or_else(PoisonError::into_inner);
        pool.get(name).map_or(0, Vec::len)
    }
}

fn resolver(registry: &Arc<Registry>) -> Arc<dyn Resolver> {
    Arc::clone(registry) as Arc<dyn Resolver>
}

/// One unstyled token per line in every theme's default foreground.
fn plaintext(
    code: &str,
    slots: Vec<ThemeSlot>,
    include_scopes: bool,
    unknown: bool,
) -> TokensResult {
    let style_for = |slot: &ThemeSlot| TokenStyle {
        color: Some(slot.theme.default_foreground_id()),
        bg: None,
        font_style: Default::default(),
    };
    let default_style = style_for(&slots[0]);
    let lines = split_lines(code)
        .into_iter()
        .map(|range| {
            let tokens = if range.is_empty() {
                Vec::new()
            } else {
                vec![ThemedToken {
                    start: 0,
                    end: range.len(),
                    style: default_style,
                    scopes: ScopeListId::EMPTY,
                }]
            };
            ThemedLine::new(range, tokens)
        })
        .collect();
    let mut styles = HashMap::new();
    if slots.len() > 1 {
        styles.insert(
            ScopeListId::EMPTY,
            slots.iter().map(style_for).collect::<Box<[TokenStyle]>>(),
        );
    }
    let scopes = include_scopes.then(|| {
        ScopeTable::new(HashMap::from([(
            ScopeListId::EMPTY,
            Vec::new().into_boxed_slice(),
        )]))
    });
    let diagnostics = if unknown {
        vec![Diagnostic {
            line: 0,
            kind: DiagnosticKind::UnknownLanguage,
        }]
    } else {
        Vec::new()
    };
    TokensResult::new(code.to_owned(), lines, slots, styles, scopes, diagnostics)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn highlighter() -> Highlighter {
        HighlighterBuilder::embedded().build().unwrap()
    }

    fn texts(result: &TokensResult) -> Vec<Vec<String>> {
        result
            .lines
            .iter()
            .map(|line| {
                let text = result.line_text(line);
                line.tokens
                    .iter()
                    .map(|t| t.text(text).to_owned())
                    .collect()
            })
            .collect()
    }

    #[test]
    fn aliases_and_case_resolve_to_the_grammar() {
        let h = highlighter();
        let js = h
            .code_to_tokens("let x = 1;", &CodeToTokensOptions::new("js", "github-dark"))
            .unwrap();
        let javascript = h
            .code_to_tokens(
                "let x = 1;",
                &CodeToTokensOptions::new("JavaScript", "github-dark"),
            )
            .unwrap();
        assert_eq!(texts(&js), texts(&javascript));
        assert!(js.diagnostics.is_empty());
        assert!(js.lines[0].tokens.len() > 3);
    }

    #[test]
    fn unknown_language_is_plaintext_with_a_diagnostic_and_text_is_silent() {
        let h = highlighter();
        let r = h
            .code_to_tokens("a b\n\nc", &CodeToTokensOptions::new("nope", "github-dark"))
            .unwrap();
        assert_eq!(
            texts(&r),
            [vec!["a b".to_owned()], vec![], vec!["c".to_owned()]]
        );
        assert_eq!(
            r.diagnostics,
            [Diagnostic {
                line: 0,
                kind: DiagnosticKind::UnknownLanguage
            }]
        );
        assert_eq!(r.color(r.lines[0].tokens[0].style.color.unwrap()), r.fg());
        let t = h
            .code_to_tokens("a", &CodeToTokensOptions::new("Text", "github-dark"))
            .unwrap();
        assert!(t.diagnostics.is_empty());
    }

    #[test]
    fn unknown_theme_is_an_error() {
        let h = highlighter();
        assert!(matches!(
            h.code_to_tokens("x", &CodeToTokensOptions::new("go", "nope")),
            Err(Error::ThemeNotFound(_))
        ));
    }

    #[test]
    fn multi_theme_matches_single_theme_per_slot() {
        let h = highlighter();
        let code = "package main\n\nfunc main() { fmt.Println(\"hi\") }";
        let themes = BTreeMap::from([
            ("light".to_owned(), "github-light".to_owned()),
            ("dark".to_owned(), "github-dark".to_owned()),
        ]);
        let multi = h
            .code_to_tokens_multi(code, &themes, &CodeToTokensOptions::new("go", ""))
            .unwrap();
        assert_eq!(multi.themes[0].key, "dark");
        assert_eq!(multi.themes[1].key, "light");
        for (slot, name) in [(0, "github-dark"), (1, "github-light")] {
            let single = h
                .code_to_tokens(code, &CodeToTokensOptions::new("go", name))
                .unwrap();
            for (ml, sl) in multi.lines.iter().zip(&single.lines) {
                assert_eq!(ml.tokens.len(), sl.tokens.len());
                for (mt, st) in ml.tokens.iter().zip(&sl.tokens) {
                    assert_eq!((mt.start, mt.end), (st.start, st.end));
                    let ms = multi.style_in(mt, slot);
                    assert_eq!(
                        multi.color_in(slot, ms.color.unwrap()),
                        single.color(st.style.color.unwrap())
                    );
                    assert_eq!(ms.font_style, st.style.font_style);
                }
            }
        }
        let distinct: std::collections::HashSet<_> = multi
            .lines
            .iter()
            .flat_map(|l| l.tokens.iter().map(|t| t.scopes))
            .collect();
        assert_eq!(multi.styles.len(), distinct.len());
    }

    #[test]
    fn include_scopes_matches_the_session_names() {
        let h = highlighter();
        let code = "{\"a\": 1}";
        let mut options = CodeToTokensOptions::new("json", "github-dark");
        options.include_scopes = true;
        let r = h.code_to_tokens(code, &options).unwrap();
        let mut session = h.session("json").unwrap();
        let raw = session.tokenize(code, TokenizeOptions::default());
        for (line, raw_line) in r.lines.iter().zip(&raw.lines) {
            for (t, rt) in line.tokens.iter().zip(raw_line) {
                let names: Vec<&str> = r.scopes_of(t).unwrap().iter().map(|s| &**s).collect();
                assert_eq!(names, session.scope_names(rt.scopes));
            }
        }
        let without = h
            .code_to_tokens(code, &CodeToTokensOptions::new("json", "github-dark"))
            .unwrap();
        assert!(without.scopes.is_none());
    }

    #[test]
    fn sessions_share_compiled_patterns() {
        let code = "let x = 1;";
        let h = highlighter();
        let mut first = h.session("javascript").unwrap();
        first.tokenize(code, TokenizeOptions::default());
        let first = first.stats();
        assert!(first.pattern_compiles > 0);
        assert_eq!(first.pattern_shared_hits, 0);

        let mut second = h.session("javascript").unwrap();
        let shared = second.tokenize(code, TokenizeOptions::default());
        let second_stats = second.stats();
        assert_eq!(second_stats.pattern_compiles, 0);
        assert_eq!(second_stats.pattern_shared_hits, first.pattern_compiles);

        let registry = h.registry();
        let mut alone = Session::new(registry.grammar("javascript").unwrap(), resolver(&registry));
        let unshared = alone.tokenize(code, TokenizeOptions::default());
        assert_eq!(alone.stats().pattern_compiles, first.pattern_compiles);
        assert_eq!(shared.lines, unshared.lines);

        let mut html = h.session("html").unwrap();
        html.tokenize("<script>let x = 1;</script>", TokenizeOptions::default());
        assert!(html.stats().pattern_shared_hits > 0);
    }

    #[test]
    fn concurrent_calls_match_a_single_threaded_run() {
        let code = "const a = [1, 2].map((n) => n * 2); // done\n".repeat(20);
        let options = CodeToTokensOptions::new("typescript", "github-dark");
        let expected = format!(
            "{:?}",
            highlighter().code_to_tokens(&code, &options).unwrap().lines
        );
        let h = highlighter();
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    for _ in 0..3 {
                        let lines = h.code_to_tokens(&code, &options).unwrap().lines;
                        assert_eq!(format!("{lines:?}"), expected);
                    }
                });
            }
        });
    }

    #[test]
    fn sessions_are_pooled_and_retired_by_footprint() {
        let h = highlighter();
        let options = CodeToTokensOptions::new("json", "github-dark");
        h.code_to_tokens("{}", &options).unwrap();
        assert_eq!(h.pooled("json"), 1);
        h.code_to_tokens("[1, 2]", &options).unwrap();
        assert_eq!(h.pooled("json"), 1);

        let tiny = HighlighterBuilder::embedded()
            .session_retire_scope_lists(1)
            .build()
            .unwrap();
        tiny.code_to_tokens("{}", &options).unwrap();
        assert_eq!(tiny.pooled("json"), 0);
    }

    #[test]
    fn concurrent_calls_agree() {
        let h = Arc::new(highlighter());
        let code = "fn main() { let x: u32 = 1; }";
        let expected = Arc::new(texts(
            &h.code_to_tokens(code, &CodeToTokensOptions::new("rust", "github-dark"))
                .unwrap(),
        ));
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let h = Arc::clone(&h);
                let expected = Arc::clone(&expected);
                std::thread::spawn(move || {
                    for _ in 0..5 {
                        let r = h
                            .code_to_tokens(code, &CodeToTokensOptions::new("rust", "github-dark"))
                            .unwrap();
                        assert_eq!(texts(&r), *expected);
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
    }

    fn assert_send_sync<T: Send + Sync>() {}

    #[test]
    fn runtime_registration_replaces_assets_and_flushes_the_pool() {
        assert_send_sync::<Highlighter>();
        let h = highlighter();
        let options = CodeToTokensOptions::new("json", "github-dark");
        h.code_to_tokens("{}", &options).unwrap();
        assert_eq!(h.pooled("json"), 1);
        assert_eq!(h.loaded_languages(), ["json"]);
        assert_eq!(h.loaded_themes(), ["github-dark"]);

        let custom = br#"{"scopeName": "source.custom", "fileTypes": ["cst"], "patterns": [{"match": "\\{", "name": "brace.custom"}]}"#;
        h.load_language("json", &custom[..]).unwrap();
        assert_eq!(h.pooled("json"), 0);
        let mut scoped = options.clone();
        scoped.include_scopes = true;
        let r = h.code_to_tokens("{}", &scoped).unwrap();
        let names: Vec<&str> = r
            .scopes_of(&r.lines[0].tokens[0])
            .unwrap()
            .iter()
            .map(|s| &**s)
            .collect();
        assert_eq!(names, ["source.custom", "brace.custom"]);
        assert_eq!(h.detect_language("a.cst").as_deref(), Some("json"));
        assert_eq!(h.languages().len(), 256);
        assert!(h.loaded_languages().contains(&"json".to_owned()));

        h.load_theme(
            "mine",
            &br##"{"name":"mine","type":"dark","colors":{"editor.foreground":"#123456","editor.background":"#222222"},"tokenColors":[]}"##[..],
        )
        .unwrap();
        let r = h
            .code_to_tokens("x", &CodeToTokensOptions::new("text", "mine"))
            .unwrap();
        assert_eq!(r.fg(), "#123456");
        assert!(h.themes().contains(&"mine".to_owned()));
        assert!(h.loaded_themes().contains(&"mine".to_owned()));

        h.register_alias("jason", "json");
        h.register_extension("JSN", "json");
        h.register_filename("CONFIG", "json");
        assert!(
            h.code_to_tokens("{}", &CodeToTokensOptions::new("jason", "github-dark"))
                .unwrap()
                .diagnostics
                .is_empty()
        );
        assert_eq!(h.detect_language("x.jsn").as_deref(), Some("json"));
        assert_eq!(h.detect_language("dir/CONFIG").as_deref(), Some("json"));

        assert!(matches!(
            h.load_language("bad", &b"{"[..]),
            Err(Error::GrammarParse(_))
        ));
        assert!(h.load_theme("bad", &b"["[..]).is_err());
        assert_eq!(h.detect_language("x.jsn").as_deref(), Some("json"));
    }

    #[test]
    fn sessions_keep_their_snapshot() {
        let h = highlighter();
        let mut session = h.session("json").unwrap();
        h.load_language(
            "json",
            &br#"{"scopeName": "source.custom", "patterns": [{"match": "\\{", "name": "brace.custom"}]}"#[..],
        )
        .unwrap();
        let old = session.tokenize("{}", TokenizeOptions::default());
        assert_ne!(
            session.scope_names(old.lines[0][0].scopes),
            ["source.custom", "brace.custom"]
        );
        let mut fresh = h.session("json").unwrap();
        let new = fresh.tokenize("{}", TokenizeOptions::default());
        assert_eq!(
            fresh.scope_names(new.lines[0][0].scopes),
            ["source.custom", "brace.custom"]
        );
    }

    #[test]
    fn readers_keep_working_while_assets_are_loaded() {
        let h = Arc::new(highlighter());
        let readers: Vec<_> = (0..3)
            .map(|_| {
                let h = Arc::clone(&h);
                std::thread::spawn(move || {
                    for _ in 0..20 {
                        let r = h
                            .code_to_tokens(
                                "let x = 1;",
                                &CodeToTokensOptions::new("js", "github-dark"),
                            )
                            .unwrap();
                        assert!(r.lines[0].tokens.len() > 3);
                    }
                })
            })
            .collect();
        for i in 0..5 {
            h.load_theme(
                &format!("t{i}"),
                &br##"{"name":"t","type":"dark","colors":{"editor.foreground":"#111111","editor.background":"#222222"},"tokenColors":[]}"##[..],
            )
            .unwrap();
            h.register_alias(&format!("a{i}"), "javascript");
        }
        for reader in readers {
            reader.join().unwrap();
        }
        assert_eq!(
            h.themes()
                .iter()
                .filter(|t| t.starts_with('t') && t.len() == 2)
                .count(),
            5
        );
    }

    #[test]
    fn max_line_length_override_and_disable() {
        let h = HighlighterBuilder::embedded()
            .max_line_length(Some(3))
            .build()
            .unwrap();
        let mut options = CodeToTokensOptions::new("json", "github-dark");
        let guarded = h.code_to_tokens("[1, 2, 3]", &options).unwrap();
        assert_eq!(guarded.diagnostics[0].kind, DiagnosticKind::TooLong);
        options.max_line_length = Some(0);
        let free = h.code_to_tokens("[1, 2, 3]", &options).unwrap();
        assert!(free.diagnostics.is_empty());
    }
}
