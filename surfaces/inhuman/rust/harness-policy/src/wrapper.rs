//! Shell command wrapper peeling (`sudo`, `doas`, `env`, `xargs`, `timeout`,
//! `nice`, `nohup`, `stdbuf`, `sh -c` / `bash -c` / `zsh -c`, inline interpreters).
//!
//! Models wrapper peeling as an OCaml-style algebraic data type (`WrapperPeel`)
//! so every downstream policy rule can exhaustively inspect privilege elevation,
//! environment mutations, transparent wrappers, subshell scripts, and inline
//! interpreter payloads.

use serde::{Deserialize, Serialize};

use crate::shell_ast::{parse_shell, Redirect, ShellExpr, ShellWord, SimpleCmd};

/// Maximum recursive wrapper nesting depth before `wrapper_chain_too_deep` fires.
pub const MAX_WRAPPER_DEPTH: usize = 8;

/// Error returned when wrapper peeling exceeds `MAX_WRAPPER_DEPTH`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WrapperDepthExceeded {
    pub depth: usize,
    pub chain: Vec<String>,
}

/// Algebraic representation of a peeled shell command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum WrapperPeel {
    /// Privilege escalation wrapper (`sudo`, `doas`).
    Privilege {
        tool: String,
        flags: Vec<String>,
        inner: Box<WrapperPeel>,
    },
    /// Environment-modifying wrapper (`env` or command prefix assignments).
    EnvMod {
        tool: String,
        assignments: Vec<(String, String)>,
        flags: Vec<String>,
        inner: Box<WrapperPeel>,
    },
    /// Transparent execution wrapper (`timeout`, `nice`, `nohup`, `stdbuf`, `xargs`, `watch`, `time`, `command`, `exec`, `builtin`).
    Transparent {
        tool: String,
        flags: Vec<String>,
        file_reads: Vec<String>,
        inner: Box<WrapperPeel>,
    },
    /// Inline shell execution (`sh -c`, `bash -c`, `zsh -c`, `dash -c`, `ksh -c`, `eval`).
    SubshellExec {
        shell: String,
        flags: Vec<String>,
        script: String,
        parsed: Option<Box<ShellExpr>>,
    },
    /// Inline interpreter execution (`python -c`, `node -e`, `perl -e`, `ruby -e`, `php -r`, `osascript -e`, `awk`, `pwsh`).
    InlineInterpreter {
        interpreter: String,
        flag: String,
        code: String,
        args: Vec<String>,
    },
    /// Terminal leaf command after all wrappers are peeled.
    Leaf {
        argv0: String,
        args: Vec<String>,
        elevated: bool,
        env_delta: Vec<(String, String)>,
        wrap_chain: Vec<String>,
        redirects: Vec<Redirect>,
        stdin_is_pipe: bool,
    },
    /// Path-qualified peeler/shell/interpreter outside standard system paths (fail-closed).
    PathBlocked {
        raw_argv0: String,
        args: Vec<String>,
    },
}

const SHELL_NAMES: &[&str] = &["sh", "bash", "zsh", "dash", "ksh"];
const PRIVILEGE_NAMES: &[&str] = &["sudo", "doas"];
const TRANSPARENT_NAMES: &[&str] = &[
    "xargs", "timeout", "nice", "nohup", "stdbuf", "watch", "time", "command", "exec", "builtin",
];
const TRUSTED_BIN_PREFIXES: &[&str] = &["/bin/", "/usr/bin/", "/usr/local/bin/", "/sbin/", "/usr/sbin/"];

/// Peels wrappers from a `SimpleCmd` up to `MAX_WRAPPER_DEPTH`.
pub fn peel_wrapper(
    cmd: &SimpleCmd,
    stdin_is_pipe: bool,
) -> Result<WrapperPeel, WrapperDepthExceeded> {
    let mut env_delta: Vec<(String, String)> = cmd
        .assignments
        .iter()
        .map(|a| (a.name.clone(), a.value.value.clone()))
        .collect();
    let wrap_chain = Vec::new();

    if !env_delta.is_empty() && !cmd.words.is_empty() {
        let assignments = env_delta.clone();
        let inner = peel_words(
            &cmd.words,
            &cmd.redirects,
            stdin_is_pipe,
            false,
            &mut env_delta,
            wrap_chain,
            1,
        )?;
        return Ok(WrapperPeel::EnvMod {
            tool: "prefix".to_string(),
            assignments,
            flags: Vec::new(),
            inner: Box::new(inner),
        });
    }

    peel_words(
        &cmd.words,
        &cmd.redirects,
        stdin_is_pipe,
        false,
        &mut env_delta,
        wrap_chain,
        0,
    )
}

fn peel_words(
    words: &[ShellWord],
    redirects: &[Redirect],
    stdin_is_pipe: bool,
    elevated: bool,
    env_delta: &mut Vec<(String, String)>,
    mut wrap_chain: Vec<String>,
    depth: usize,
) -> Result<WrapperPeel, WrapperDepthExceeded> {
    if depth > MAX_WRAPPER_DEPTH {
        return Err(WrapperDepthExceeded {
            depth,
            chain: wrap_chain,
        });
    }

    let Some(argv0_word) = words.first() else {
        return Ok(WrapperPeel::Leaf {
            argv0: String::new(),
            args: Vec::new(),
            elevated,
            env_delta: env_delta.clone(),
            wrap_chain,
            redirects: redirects.to_vec(),
            stdin_is_pipe,
        });
    };

    let raw_argv0 = argv0_word.value.as_str();
    let suffix: Vec<String> = words[1..].iter().map(|w| w.value.clone()).collect();
    let base = basename(raw_argv0);

    // Path-qualified wrapper or interpreter outside trusted system dirs -> PathBlocked.
    if raw_argv0.contains('/')
        && (is_peeler_name(base) || normalize_interpreter(base).is_some())
        && !TRUSTED_BIN_PREFIXES.iter().any(|p| raw_argv0.starts_with(p))
    {
        return Ok(WrapperPeel::PathBlocked {
            raw_argv0: raw_argv0.to_string(),
            args: suffix,
        });
    }

    // 1. Privilege wrappers (`sudo`, `doas`).
    if PRIVILEGE_NAMES.contains(&base) {
        let value_flags = value_flags_for(base);
        let boundary = scan_passthrough_boundary(&suffix, value_flags, false);
        let flags = suffix[..boundary.min(suffix.len())].to_vec();
        wrap_chain.push(base.to_string());
        if boundary >= suffix.len() {
            // Bare `sudo -i` / `sudo -s` / `sudo` with no inner command.
            return Ok(WrapperPeel::Privilege {
                tool: base.to_string(),
                flags,
                inner: Box::new(WrapperPeel::Leaf {
                    argv0: String::new(),
                    args: Vec::new(),
                    elevated: true,
                    env_delta: env_delta.clone(),
                    wrap_chain,
                    redirects: redirects.to_vec(),
                    stdin_is_pipe,
                }),
            });
        }
        let inner = peel_words(
            &words[1 + boundary..],
            redirects,
            stdin_is_pipe,
            true,
            env_delta,
            wrap_chain,
            depth + 1,
        )?;
        return Ok(WrapperPeel::Privilege {
            tool: base.to_string(),
            flags,
            inner: Box::new(inner),
        });
    }

    // 2. `env` wrapper.
    if base == "env" {
        let value_flags = value_flags_for("env");
        let boundary = scan_passthrough_boundary(&suffix, value_flags, true);
        let mut flags = Vec::new();
        let mut assignments = Vec::new();
        for tok in &suffix[..boundary.min(suffix.len())] {
            if let Some((k, v)) = split_var_assignment(tok) {
                assignments.push((k.to_string(), v.to_string()));
                env_delta.push((k.to_string(), v.to_string()));
            } else {
                flags.push(tok.clone());
            }
        }
        wrap_chain.push("env".to_string());
        if boundary >= suffix.len() {
            return Ok(WrapperPeel::Leaf {
                argv0: "env".to_string(),
                args: suffix,
                elevated,
                env_delta: env_delta.clone(),
                wrap_chain,
                redirects: redirects.to_vec(),
                stdin_is_pipe,
            });
        }
        let inner = peel_words(
            &words[1 + boundary..],
            redirects,
            stdin_is_pipe,
            elevated,
            env_delta,
            wrap_chain,
            depth + 1,
        )?;
        return Ok(WrapperPeel::EnvMod {
            tool: "env".to_string(),
            assignments,
            flags,
            inner: Box::new(inner),
        });
    }

    // 3. Transparent wrappers (`xargs`, `timeout`, `nice`, `nohup`, `stdbuf`, etc.).
    if TRANSPARENT_NAMES.contains(&base) {
        let value_flags = value_flags_for(base);
        let skip_pos = if base == "timeout" { 1 } else { 0 };
        let boundary = scan_passthrough_boundary(&suffix, value_flags, false) + skip_pos;
        let flags = suffix[..boundary.min(suffix.len())].to_vec();
        let file_reads = wrapper_file_reads(base, &suffix);
        wrap_chain.push(base.to_string());
        if boundary >= suffix.len() {
            return Ok(WrapperPeel::Leaf {
                argv0: base.to_string(),
                args: suffix,
                elevated,
                env_delta: env_delta.clone(),
                wrap_chain,
                redirects: redirects.to_vec(),
                stdin_is_pipe,
            });
        }
        let inner = peel_words(
            &words[1 + boundary..],
            redirects,
            stdin_is_pipe,
            elevated,
            env_delta,
            wrap_chain,
            depth + 1,
        )?;
        return Ok(WrapperPeel::Transparent {
            tool: base.to_string(),
            flags,
            file_reads,
            inner: Box::new(inner),
        });
    }

    // 4. `eval` subshell execution.
    if base == "eval" {
        let script = suffix.join(" ");
        let parsed = parse_shell(&script).ok().map(Box::new);
        return Ok(WrapperPeel::SubshellExec {
            shell: "eval".to_string(),
            flags: Vec::new(),
            script,
            parsed,
        });
    }

    // 5. Shell `-c` execution (`sh -c`, `bash -c`, `zsh -c`, `dash -c`, `ksh -c`).
    if SHELL_NAMES.contains(&base) {
        if let Some((flags, script)) = extract_shell_c(&suffix) {
            let parsed = parse_shell(&script).ok().map(Box::new);
            return Ok(WrapperPeel::SubshellExec {
                shell: base.to_string(),
                flags,
                script,
                parsed,
            });
        }
    }

    // 6. Inline interpreters (`python -c`, `node -e`, `perl -e`, `ruby -e`, `php -r`, `osascript -e`, `awk`, `pwsh`).
    if let Some(interp) = normalize_interpreter(base) {
        if let Some((flag, code)) = extract_interpreter_inline(interp, &suffix) {
            return Ok(WrapperPeel::InlineInterpreter {
                interpreter: interp.to_string(),
                flag,
                code,
                args: suffix,
            });
        }
    }

    // 7. Terminal leaf.
    Ok(WrapperPeel::Leaf {
        argv0: raw_argv0.to_string(),
        args: suffix,
        elevated,
        env_delta: env_delta.clone(),
        wrap_chain,
        redirects: redirects.to_vec(),
        stdin_is_pipe,
    })
}

/// Peels a leading `cd <dir> && <rest>` or `cd <dir>; <rest>` off a shell command.
pub fn peel_leading_cd(source: &str) -> Option<(String, String)> {
    let ast = parse_shell(source).ok()?;
    match ast {
        ShellExpr::Simple(cmd) => {
            let cwd = cwd_only_path(&cmd)?;
            Some((cwd, String::new()))
        }
        ShellExpr::AndOr { head, rest } => {
            if rest.first().map(|(op, _)| *op) != Some(crate::shell_ast::AndOrOp::And) {
                return None;
            }
            let ShellExpr::Simple(cmd) = *head else {
                return None;
            };
            let cwd = cwd_only_path(&cmd)?;
            let rem = rest
                .iter()
                .map(|(_, e)| crate::shell_ast::expr_to_raw(e))
                .collect::<Vec<_>>()
                .join(" && ");
            Some((cwd, rem))
        }
        ShellExpr::List(items) if !items.is_empty() => {
            let ShellExpr::Simple(cmd) = &items[0] else {
                return None;
            };
            let cwd = cwd_only_path(cmd)?;
            let rem = items[1..]
                .iter()
                .map(crate::shell_ast::expr_to_raw)
                .collect::<Vec<_>>()
                .join("; ");
            Some((cwd, rem))
        }
        _ => None,
    }
}

fn cwd_only_path(cmd: &SimpleCmd) -> Option<String> {
    if !cmd.assignments.is_empty() || !cmd.redirects.is_empty() {
        return None;
    }
    let argv0 = cmd.argv0()?;
    if !argv0.literal {
        return None;
    }
    let (name, args) = if matches!(argv0.value.as_str(), "builtin" | "command") {
        let first = cmd.args().first()?;
        if !first.literal || first.value != "cd" {
            return None;
        }
        ("cd", &cmd.args()[1..])
    } else {
        (argv0.value.as_str(), cmd.args())
    };
    if name != "cd" || args.len() != 1 {
        return None;
    }
    let dest = &args[0];
    if !dest.literal || dest.value.is_empty() || dest.value.starts_with('-') {
        return None;
    }
    Some(dest.value.clone())
}

fn is_peeler_name(name: &str) -> bool {
    PRIVILEGE_NAMES.contains(&name)
        || TRANSPARENT_NAMES.contains(&name)
        || SHELL_NAMES.contains(&name)
        || matches!(name, "env" | "eval" | "source" | ".")
}

pub(crate) fn basename(raw: &str) -> &str {
    match raw.rfind('/') {
        Some(idx) if idx + 1 < raw.len() => &raw[idx + 1..],
        _ => raw,
    }
}

pub(crate) fn normalize_interpreter(base: &str) -> Option<&'static str> {
    let lower = base.to_ascii_lowercase();
    if is_versioned_prefix(&lower, "python") || is_versioned_prefix(&lower, "pypy") {
        return Some("python");
    }
    if lower == "node" || lower == "nodejs" {
        return Some("node");
    }
    if lower == "bun" {
        return Some("bun");
    }
    if lower == "deno" {
        return Some("deno");
    }
    if is_versioned_prefix(&lower, "perl") {
        return Some("perl");
    }
    if is_versioned_prefix(&lower, "ruby") {
        return Some("ruby");
    }
    if is_versioned_prefix(&lower, "php") {
        return Some("php");
    }
    if is_versioned_prefix(&lower, "lua") || lower == "luajit" {
        return Some("lua");
    }
    if lower == "osascript" {
        return Some("osascript");
    }
    if matches!(lower.as_str(), "awk" | "gawk" | "mawk" | "nawk") {
        return Some("awk");
    }
    if lower == "pwsh" || lower == "powershell" {
        return Some("pwsh");
    }
    if lower == "tclsh" {
        return Some("tclsh");
    }
    None
}

fn is_versioned_prefix(s: &str, prefix: &str) -> bool {
    let Some(rest) = s.strip_prefix(prefix) else {
        return false;
    };
    rest.is_empty() || rest.bytes().all(|b| b.is_ascii_digit() || b == b'.')
}

fn value_flags_for(tool: &str) -> &'static [&'static str] {
    match tool {
        "xargs" => &[
            "-a", "--arg-file", "-d", "--delimiter", "-E", "-e", "--eof", "-I", "-i", "--replace",
            "-L", "-l", "--max-lines", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars",
        ],
        "env" => &["-C", "--chdir", "-S", "--split-string", "-u", "--unset"],
        "timeout" => &["-k", "--kill-after", "-s", "--signal"],
        "nice" => &["-n", "--adjustment"],
        "watch" => &["-n", "--interval", "-d", "--differences", "-t", "-e"],
        "time" => &["-p"],
        "stdbuf" => &["-i", "--input", "-o", "--output", "-e", "--error"],
        "exec" => &["-a"],
        "sudo" => &[
            "-C", "--close-from", "-D", "--chdir", "-g", "--group", "-h", "--host", "-l", "-p",
            "--prompt", "-r", "--role", "-t", "--type", "-U", "--other-user", "-u", "--user",
        ],
        "doas" => &["-C", "-u"],
        _ => &[],
    }
}

fn scan_passthrough_boundary(args: &[String], value_flags: &[&str], skip_var_assignments: bool) -> usize {
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if skip_var_assignments && split_var_assignment(arg).is_some() {
            i += 1;
            continue;
        }
        if arg == "--" {
            return i + 1;
        }
        if !arg.starts_with('-') || arg == "-" {
            break;
        }
        if arg.contains('=') {
            i += 1;
            continue;
        }
        if arg.len() > 2 && !arg.starts_with("--") {
            let mut step = 1;
            let bytes = arg.as_bytes();
            for (k, &ch) in bytes[1..].iter().enumerate() {
                let short = format!("-{}", ch as char);
                if value_flags.contains(&short.as_str()) {
                    if k + 2 < bytes.len() {
                        step = 1;
                    } else if i + 1 < args.len() && !args[i + 1].starts_with('-') {
                        step = 2;
                    }
                    break;
                }
            }
            i += step;
            continue;
        }
        if value_flags.contains(&arg.as_str()) && i + 1 < args.len() && !args[i + 1].starts_with('-') {
            i += 2;
        } else {
            i += 1;
        }
    }
    i
}

fn wrapper_file_reads(tool: &str, suffix: &[String]) -> Vec<String> {
    if tool != "xargs" {
        return Vec::new();
    }
    let mut reads = Vec::new();
    let mut i = 0;
    while i < suffix.len() {
        let arg = &suffix[i];
        if arg == "--" {
            break;
        }
        if arg == "-a" || arg == "--arg-file" {
            if let Some(next) = suffix.get(i + 1) {
                if next != "--" && !next.starts_with('-') {
                    reads.push(next.clone());
                    i += 2;
                    continue;
                }
            }
        } else if let Some(val) = arg.strip_prefix("--arg-file=") {
            if !val.is_empty() {
                reads.push(val.to_string());
            }
        } else if let Some(val) = arg.strip_prefix("-a=") {
            if !val.is_empty() {
                reads.push(val.to_string());
            }
        }
        i += 1;
    }
    reads
}

fn split_var_assignment(s: &str) -> Option<(&str, &str)> {
    let (k, v) = s.split_once('=')?;
    let mut chars = k.chars();
    let first = chars.next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    if chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        Some((k, v))
    } else {
        None
    }
}

fn extract_shell_c(suffix: &[String]) -> Option<(Vec<String>, String)> {
    let mut flags = Vec::new();
    let mut seen_c = false;
    let mut i = 0;
    while i < suffix.len() {
        let arg = &suffix[i];
        if arg == "--" {
            if seen_c {
                return suffix.get(i + 1).map(|s| (flags, s.clone()));
            }
            return None;
        }
        if seen_c {
            if !arg.starts_with('-') {
                return Some((flags, arg.clone()));
            }
            flags.push(arg.clone());
            i += 1;
            continue;
        }
        if arg == "-c" {
            seen_c = true;
            flags.push(arg.clone());
            i += 1;
            continue;
        }
        if arg.starts_with('-') && !arg.starts_with("--") && arg.len() > 2 && arg[1..].contains('c') {
            seen_c = true;
            flags.push(arg.clone());
            i += 1;
            continue;
        }
        if arg.starts_with('-') || arg.starts_with('+') {
            flags.push(arg.clone());
            if matches!(arg.as_str(), "-o" | "-O" | "+o" | "+O" | "--rcfile" | "--init-file") {
                if let Some(v) = suffix.get(i + 1) {
                    flags.push(v.clone());
                    i += 2;
                    continue;
                }
            }
            i += 1;
            continue;
        }
        // Positional script file, not `-c`.
        return None;
    }
    None
}

fn extract_interpreter_inline(interp: &str, suffix: &[String]) -> Option<(String, String)> {
    let inline_flags: &[&str] = match interp {
        "python" => &["-c"],
        "node" => &["-e", "--eval", "-p", "--print"],
        "bun" => &["-e", "--eval", "-p", "--print"],
        "deno" => &["--eval"],
        "perl" => &["-e", "-E"],
        "ruby" => &["-e"],
        "php" => &["-r", "-R"],
        "lua" => &["-e"],
        "osascript" => &["-e"],
        "awk" => &["-e", "--source"],
        "pwsh" => &["-c", "-command", "-e", "-encodedcommand", "-enc", "-ec"],
        _ => &[],
    };

    for (i, arg) in suffix.iter().enumerate() {
        let norm = if interp == "pwsh" {
            arg.to_ascii_lowercase()
        } else {
            arg.clone()
        };
        if inline_flags.contains(&norm.as_str()) {
            if let Some(code) = suffix.get(i + 1) {
                return Some((arg.clone(), code.clone()));
            }
        }
        if let Some((f, v)) = norm.split_once('=') {
            if inline_flags.contains(&f) {
                return Some((f.to_string(), v.to_string()));
            }
        }
    }

    // `bun eval "..."` / `deno eval "..."`
    if matches!(interp, "bun" | "deno") {
        if let Some(first) = suffix.first() {
            if first == "eval" || (interp == "bun" && first == "e") {
                if let Some(code) = suffix.get(1) {
                    return Some((first.clone(), code.clone()));
                }
            }
        }
    }

    // `awk 'program' [files...]` (first positional when no `-f`/`--file`).
    if interp == "awk" {
        let mut i = 0;
        let mut has_file_flag = false;
        while i < suffix.len() {
            let arg = &suffix[i];
            if arg == "-f" || arg == "--file" {
                has_file_flag = true;
                i += 2;
                continue;
            }
            if arg.starts_with("-f") || arg.starts_with("--file=") {
                has_file_flag = true;
                i += 1;
                continue;
            }
            if matches!(arg.as_str(), "-F" | "-v" | "--field-separator" | "--assign") {
                i += 2;
                continue;
            }
            if arg.starts_with('-') {
                i += 1;
                continue;
            }
            if !has_file_flag {
                return Some(("awk-program".to_string(), arg.clone()));
            }
            break;
        }
    }

    None
}
