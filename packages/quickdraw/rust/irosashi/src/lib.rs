//! Syntax highlighting with TextMate grammars and VS Code themes.
//!
//! Irosashi is a Rust TextMate tokenization and theme-matching engine backed
//! by a pre-parsed binary corpus (`corpus.bin`).
//!
//! # Architecture
//!
//! - [`Highlighter`] is the main entry point: it owns a registry of grammars and
//!   themes and provides [`Highlighter::code_to_tokens`] and
//!   [`Highlighter::code_to_tokens_multi`].
//! - [`Session`] is the low-level tokenizer for one grammar, useful for incremental
//!   or line-by-line tokenization.

pub(crate) mod grammar;
pub(crate) mod highlighter;
pub(crate) mod regex;
pub(crate) mod registry;
pub(crate) mod scope;
pub(crate) mod theme;
pub(crate) mod token;
pub(crate) mod tokenizer;

mod error;

pub use error::Error;
pub use highlighter::{CodeToTokensOptions, Highlighter, HighlighterBuilder};
pub use registry::{AssetSource, Registry, RegistryBuilder, ThemeColors};
pub use scope::{ScopeId, ScopeListId};
pub use theme::{ColorId, FontStyle, Theme};
pub use token::{
    Diagnostic, DiagnosticKind, LineRange, ScopeTable, ThemeSlot, ThemedLine, ThemedToken, Token,
    TokenStyle, TokensResult, in_ranges,
};
pub use tokenizer::{Session, SessionStats, StateStack, TokenizeOptions, split_lines};

/// Unstable internals for fuzz targets and corpus verification/building. Not part of the public API.
#[doc(hidden)]
pub mod fuzz_internals {
    pub use crate::grammar::{Grammar, ROOT_RULE_ID, compile_patterns};
    pub use crate::registry::{CorpusEncoder, GrammarMeta};
}

/// Deterministically verify and rebuild `corpus.bin`.
#[cfg(not(target_arch = "wasm32"))]
pub mod corpus_tools {
    pub use crate::registry::{build_corpus_from_source, verify_corpus_blob};
}
