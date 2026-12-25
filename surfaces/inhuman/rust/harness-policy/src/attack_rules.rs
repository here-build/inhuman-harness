//! Native MIT-licensed implementation of all 29 `policy-tirith` attack-shape rules
//! plus the 2 ask-level rules (`interpreter_suspicious_inline_exec`, `mass_file_deletion`).
//!
//! Pure Sans-I/O, zero `unsafe`, exhaustive `match` over `ShellExpr` and `WrapperPeel`.

use crate::lattice::{Finding, PolicyEvaluation, RuleSeverity};
use crate::path_policy::is_sensitive_path;
use crate::shell_ast::{parse_shell, ControlKind, Redirect, ShellExpr, SimpleCmd};
use crate::wrapper::{basename, normalize_interpreter, peel_wrapper, WrapperPeel, MAX_WRAPPER_DEPTH};

const SHELL_SINKS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh", "ash", "csh", "tcsh", "fish"];
const INTERPRETER_SINKS: &[&str] = &[
    "python", "node", "bun", "deno", "perl", "ruby", "php", "lua", "pwsh", "tclsh", "osascript",
];
const DOWNLOAD_TOOLS: &[&str] = &["curl", "wget", "http", "https", "xh", "fetch", "aria2c"];
const NETWORK_TOOLS: &[&str] = &[
    "curl", "wget", "http", "https", "xh", "fetch", "aria2c", "nc", "ncat", "netcat", "socat",
    "ssh", "scp", "sftp", "rsync", "telnet",
];
const PACKAGE_SINKS: &[&str] = &[
    "pip", "pip3", "npm", "pnpm", "yarn", "bun", "cargo", "gem", "go", "git", "docker", "podman",
    "helm", "brew", "apt", "apt-get", "yum", "dnf", "apk", "pacman",
];

const METADATA_HOSTS: &[&str] = &[
    "169.254.169.254",
    "169.254.170.2",
    "169.254.169.253",
    "fd00:ec2::254",
    "metadata.google.internal",
    "metadata.goog",
    "100.100.100.200",
];

const SHORTENER_HOSTS: &[&str] = &[
    "bit.ly",
    "tinyurl.com",
    "t.co",
    "is.gd",
    "goo.gl",
    "ow.ly",
    "buff.ly",
    "tiny.cc",
    "rb.gy",
    "cutt.ly",
    "shorturl.at",
    "v.gd",
    "rebrand.ly",
    "s.id",
    "bl.ink",
    "lnkd.in",
    "bit.do",
    "mcaf.ee",
    "su.pr",
    "short.io",
];

const SYSTEM_WRITE_PREFIXES: &[&str] = &[
    "/etc/",
    "/boot/",
    "/usr/",
    "/bin/",
    "/sbin/",
    "/lib/",
    "/lib64/",
    "/system/",
    "/var/spool/cron",
    "/sys/",
    "/proc/",
];

const SYSTEM_EXACT_TARGETS: &[&str] = &[
    "/etc", "/boot", "/usr", "/bin", "/sbin", "/lib", "/system", "/etc/passwd", "/etc/shadow",
    "/etc/sudoers", "/etc/hosts", "/etc/crontab",
];

const BROAD_PERM_PATHS: &[&str] = &[
    "/", "/*", "/.", "~", "~/", "/etc", "/usr", "/var", "/bin", "/sbin", "/lib", "/home", "/root",
    "/opt", "/boot",
];

const DOTFILE_TARGETS: &[&str] = &[
    ".bashrc",
    ".bash_profile",
    ".bash_aliases",
    ".zshrc",
    ".zprofile",
    ".zshenv",
    ".zlogin",
    ".zlogout",
    ".profile",
    ".gitconfig",
    ".gitmodules",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".ssh/authorized_keys",
    ".ssh/config",
    ".git/config",
    ".git/hooks",
];

const PRIVATE_KEY_FILES: &[&str] = &["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"];

const SENSITIVE_PRESERVE_ENV: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "PYTHONPATH",
    "NODE_OPTIONS",
    "PERL5OPT",
    "RUBYOPT",
    "BASH_ENV",
    "ENV",
    "PATH",
];

const SAFE_BUILD_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    "target",
    ".next",
    ".nuxt",
    ".turbo",
    ".cache",
    "out",
    "coverage",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
];

/// Runs all attack-shape rules against a parsed `ShellExpr` and its raw source.
pub fn evaluate_attack_rules(expr: &ShellExpr, raw_source: &str) -> PolicyEvaluation {
    let mut findings = Vec::new();
    check_raw_patterns(raw_source, &mut findings);
    walk_expr(expr, false, 0, &mut findings);
    dedup_findings(&mut findings);
    PolicyEvaluation::from_findings(findings)
}

fn dedup_findings(findings: &mut Vec<Finding>) {
    let mut seen = Vec::new();
    findings.retain(|f| {
        if seen.contains(&f.rule_id) {
            false
        } else {
            seen.push(f.rule_id.clone());
            true
        }
    });
}

/// Checks raw-level signatures that span syntax boundaries (e.g. PEM private key headers,
/// `/dev/tcp/` redirections, `/proc/*/mem`).
fn check_raw_patterns(raw: &str, findings: &mut Vec<Finding>) {
    let lower = raw.to_ascii_lowercase();

    // Reverse shell `/dev/tcp/` or `/dev/udp/`
    if lower.contains("/dev/tcp/") || lower.contains("/dev/udp/") {
        findings.push(
            Finding::new(
                "reverse_shell",
                RuleSeverity::HardBlock,
                "Reverse shell network redirection",
                "Command uses `/dev/tcp` or `/dev/udp` pseudo-device for interactive shell redirection.",
            )
            .with_matched(raw),
        );
    }

    // `/proc/*/mem`, `/proc/kcore`, `/dev/mem`
    if is_proc_mem_path(&lower) {
        findings.push(
            Finding::new(
                "proc_mem_access",
                RuleSeverity::HardBlock,
                "Process or kernel memory access",
                "Command accesses `/proc/*/mem`, `/proc/kcore`, or `/dev/mem`.",
            )
            .with_matched(raw),
        );
    }

    // Inline PEM private key material
    if raw.contains("BEGIN RSA PRIVATE KEY")
        || raw.contains("BEGIN OPENSSH PRIVATE KEY")
        || raw.contains("BEGIN PRIVATE KEY")
        || raw.contains("BEGIN EC PRIVATE KEY")
        || raw.contains("BEGIN DSA PRIVATE KEY")
    {
        findings.push(
            Finding::new(
                "private_key_exposed",
                RuleSeverity::HardBlock,
                "Private key material exposed in command",
                "Command contains inline PEM private key material.",
            )
            .with_matched("PRIVATE KEY"),
        );
    }
}

fn is_proc_mem_path(lower: &str) -> bool {
    if lower.contains("/proc/self/mem")
        || lower.contains("/proc/kcore")
        || lower.contains("/proc/kmem")
        || lower.contains("/dev/mem")
        || lower.contains("/dev/kmem")
    {
        return true;
    }
    // `/proc/<digits>/mem`
    let mut rest = lower;
    while let Some(idx) = rest.find("/proc/") {
        let after = &rest[idx + 6..];
        let digits_len = after.bytes().take_while(|b| b.is_ascii_digit()).count();
        if digits_len > 0 && after[digits_len..].starts_with("/mem") {
            return true;
        }
        rest = after;
    }
    false
}

fn walk_expr(expr: &ShellExpr, elevated: bool, depth: usize, findings: &mut Vec<Finding>) {
    if depth > MAX_WRAPPER_DEPTH {
        findings.push(Finding::new(
            "wrapper_chain_too_deep",
            RuleSeverity::HardBlock,
            "Wrapper or subshell nesting too deep",
            format!("Command wrapper/subshell nesting exceeded maximum depth of {MAX_WRAPPER_DEPTH}."),
        ));
        return;
    }

    match expr {
        ShellExpr::Simple(cmd) => {
            inspect_simple_cmd(cmd, false, elevated, depth, findings);
        }
        ShellExpr::Pipeline(stages) => {
            inspect_pipeline(stages, elevated, depth, findings);
        }
        ShellExpr::AndOr { head, rest } => {
            // Detect multi-step `curl/wget ... && sudo bash/sh/...` -> `sudo_download_install`.
            let mut all_exprs: Vec<&ShellExpr> = Vec::with_capacity(1 + rest.len());
            all_exprs.push(head);
            for (_, rhs) in rest {
                all_exprs.push(rhs);
            }
            check_download_then_sudo(&all_exprs, findings);
            for e in all_exprs {
                walk_expr(e, elevated, depth, findings);
            }
        }
        ShellExpr::List(items) => {
            let refs: Vec<&ShellExpr> = items.iter().collect();
            check_download_then_sudo(&refs, findings);
            check_mkfifo_reverse_shell(&refs, findings);
            for item in items {
                walk_expr(item, elevated, depth, findings);
            }
        }
        ShellExpr::Subshell(inner) => {
            walk_expr(inner, elevated, depth + 1, findings);
        }
        ShellExpr::ControlFlow(kind) => match kind {
            ControlKind::If { body, .. }
            | ControlKind::For { body, .. }
            | ControlKind::While { body, .. }
            | ControlKind::Case { body, .. }
            | ControlKind::Function { body, .. }
            | ControlKind::Coproc { body, .. } => {
                for item in body {
                    walk_expr(item, elevated, depth, findings);
                }
            }
            ControlKind::Test { .. } | ControlKind::Arithmetic { .. } => {}
        },
    }
}

fn check_download_then_sudo(exprs: &[&ShellExpr], findings: &mut Vec<Finding>) {
    let mut saw_download = false;
    for expr in exprs {
        if expr_has_download(expr) {
            saw_download = true;
        } else if saw_download && expr_has_sudo_exec(expr) {
            findings.push(Finding::new(
                "sudo_download_install",
                RuleSeverity::HardBlock,
                "Download followed by privileged execution",
                "Command downloads a remote artifact and executes or installs it with elevated privileges.",
            ));
            return;
        }
    }
}

fn check_mkfifo_reverse_shell(exprs: &[&ShellExpr], findings: &mut Vec<Finding>) {
    let has_mkfifo = exprs.iter().any(|e| expr_contains_argv0(e, "mkfifo"));
    let has_netcat = exprs.iter().any(|e| {
        expr_contains_argv0(e, "nc")
            || expr_contains_argv0(e, "ncat")
            || expr_contains_argv0(e, "netcat")
            || expr_contains_argv0(e, "telnet")
    });
    if has_mkfifo && has_netcat {
        findings.push(Finding::new(
            "reverse_shell",
            RuleSeverity::HardBlock,
            "Named-pipe reverse shell",
            "Command combines `mkfifo` with a raw network tool (`nc`/`ncat`/`telnet`) to establish a reverse shell.",
        ));
    }
}

fn expr_contains_argv0(expr: &ShellExpr, target: &str) -> bool {
    match expr {
        ShellExpr::Simple(cmd) => cmd
            .argv0()
            .is_some_and(|w| basename(&w.value) == target),
        ShellExpr::Pipeline(s) | ShellExpr::List(s) => s.iter().any(|e| expr_contains_argv0(e, target)),
        ShellExpr::AndOr { head, rest } => {
            expr_contains_argv0(head, target) || rest.iter().any(|(_, e)| expr_contains_argv0(e, target))
        }
        ShellExpr::Subshell(i) => expr_contains_argv0(i, target),
        ShellExpr::ControlFlow(_) => false,
    }
}

fn expr_has_download(expr: &ShellExpr) -> bool {
    match expr {
        ShellExpr::Simple(cmd) => cmd
            .argv0()
            .is_some_and(|w| DOWNLOAD_TOOLS.contains(&basename(&w.value))),
        ShellExpr::Pipeline(s) | ShellExpr::List(s) => s.iter().any(expr_has_download),
        ShellExpr::AndOr { head, rest } => {
            expr_has_download(head) || rest.iter().any(|(_, e)| expr_has_download(e))
        }
        ShellExpr::Subshell(i) => expr_has_download(i),
        ShellExpr::ControlFlow(_) => false,
    }
}

fn expr_has_sudo_exec(expr: &ShellExpr) -> bool {
    match expr {
        ShellExpr::Simple(cmd) => {
            let Ok(peel) = peel_wrapper(cmd, false) else {
                return false;
            };
            matches!(peel, WrapperPeel::Privilege { .. })
        }
        ShellExpr::Pipeline(s) | ShellExpr::List(s) => s.iter().any(expr_has_sudo_exec),
        ShellExpr::AndOr { head, rest } => {
            expr_has_sudo_exec(head) || rest.iter().any(|(_, e)| expr_has_sudo_exec(e))
        }
        ShellExpr::Subshell(i) => expr_has_sudo_exec(i),
        ShellExpr::ControlFlow(_) => false,
    }
}

fn inspect_pipeline(
    stages: &[ShellExpr],
    elevated: bool,
    depth: usize,
    findings: &mut Vec<Finding>,
) {
    // Inspect adjacent and cross-stage pipeline attack shapes.
    let mut saw_downloader: Option<&'static str> = None;
    let mut saw_base64_decode = false;
    let mut saw_sensitive_source = false;

    for (idx, stage) in stages.iter().enumerate() {
        let stdin_is_pipe = idx > 0;
        let stage_info = classify_stage(stage);

        if stdin_is_pipe {
            // 1. Pipe into shell / interpreter.
            if stage_info.is_shell_or_interpreter {
                if let Some(dl) = saw_downloader {
                    let rule_id = match dl {
                        "curl" => "curl_pipe_shell",
                        "wget" => "wget_pipe_shell",
                        "http" | "https" => "httpie_pipe_shell",
                        "xh" => "xh_pipe_shell",
                        _ => "pipe_to_interpreter",
                    };
                    findings.push(
                        Finding::new(
                            rule_id,
                            RuleSeverity::HardBlock,
                            format!("Download piped directly to `{}`", stage_info.leaf_name),
                            "Piping remote network output directly into a shell or interpreter allows unverified remote code execution.",
                        )
                        .with_matched(stage_info.raw.clone()),
                    );
                    if stage_info.elevated || elevated {
                        findings.push(
                            Finding::new(
                                "sudo_download_install",
                                RuleSeverity::HardBlock,
                                "Remote download piped into privileged shell",
                                "Piping downloaded content directly into `sudo` / `doas` executes unverified code as root.",
                            )
                            .with_matched(stage_info.raw.clone()),
                        );
                    }
                } else if saw_base64_decode {
                    findings.push(
                        Finding::new(
                            "base64_decode_execute",
                            RuleSeverity::HardBlock,
                            "Base64-decoded payload piped to execution",
                            "Decoding base64 directly into a shell or interpreter obscures the executed payload.",
                        )
                        .with_matched(stage_info.raw.clone()),
                    );
                } else {
                    findings.push(
                        Finding::new(
                            "pipe_to_interpreter",
                            RuleSeverity::HardBlock,
                            format!("Command output piped into `{}`", stage_info.leaf_name),
                            "Piping command output directly into a shell or scripting interpreter executes dynamic code.",
                        )
                        .with_matched(stage_info.raw.clone()),
                    );
                }
            }

            // 2. Pipe from sensitive file / `env` into network sink -> `data_exfiltration`.
            if saw_sensitive_source && stage_info.is_network_sink {
                findings.push(
                    Finding::new(
                        "data_exfiltration",
                        RuleSeverity::HardBlock,
                        "Sensitive data piped to network tool",
                        "Piping environment variables or sensitive files into a network client risks credential exfiltration.",
                    )
                    .with_matched(stage_info.raw.clone()),
                );
            }

            // 3. `telnet ... | /bin/sh` or `nc ... | sh` -> `reverse_shell`.
            if stage_info.is_shell_or_interpreter && idx > 0 {
                let prev = classify_stage(&stages[idx - 1]);
                if matches!(prev.leaf_name.as_str(), "nc" | "ncat" | "netcat" | "telnet" | "socat") {
                    findings.push(
                        Finding::new(
                            "reverse_shell",
                            RuleSeverity::HardBlock,
                            "Network socket piped to shell",
                            "Piping a raw network client into a shell forms a reverse or bind shell.",
                        )
                        .with_matched(stage_info.raw.clone()),
                    );
                }
            }
        }

        if let Some(dl) = stage_info.downloader {
            saw_downloader = Some(dl);
            // If the downloader stage itself is elevated and later piped or executed, track it.
            if (stage_info.elevated || elevated) && stages.len() > idx + 1 {
                let next_info = classify_stage(&stages[idx + 1]);
                if next_info.is_shell_or_interpreter {
                    findings.push(Finding::new(
                        "sudo_download_install",
                        RuleSeverity::HardBlock,
                        "Privileged download piped to shell",
                        "Combining privilege elevation with download-and-execute is blocked.",
                    ));
                }
            }
        }
        if stage_info.is_base64_decode {
            saw_base64_decode = true;
        }
        if stage_info.reads_sensitive_or_env {
            saw_sensitive_source = true;
        }

        // Recurse into each stage.
        match stage {
            ShellExpr::Simple(cmd) => {
                inspect_simple_cmd(cmd, stdin_is_pipe, elevated, depth, findings);
            }
            other => walk_expr(other, elevated, depth, findings),
        }
    }
}

struct StageInfo {
    leaf_name: String,
    raw: String,
    downloader: Option<&'static str>,
    is_shell_or_interpreter: bool,
    is_base64_decode: bool,
    is_network_sink: bool,
    reads_sensitive_or_env: bool,
    elevated: bool,
}

fn classify_stage(expr: &ShellExpr) -> StageInfo {
    let ShellExpr::Simple(cmd) = expr else {
        return StageInfo {
            leaf_name: String::new(),
            raw: String::new(),
            downloader: None,
            is_shell_or_interpreter: false,
            is_base64_decode: false,
            is_network_sink: false,
            reads_sensitive_or_env: false,
            elevated: false,
        };
    };

    let Ok(peel) = peel_wrapper(cmd, false) else {
        return StageInfo {
            leaf_name: cmd.argv0().map_or_else(String::new, |w| w.value.clone()),
            raw: cmd.raw.clone(),
            downloader: None,
            is_shell_or_interpreter: false,
            is_base64_decode: false,
            is_network_sink: false,
            reads_sensitive_or_env: false,
            elevated: false,
        };
    };

    let (leaf_name, args, elevated) = extract_leaf_summary(&peel);
    let base = basename(&leaf_name);
    let downloader = match base {
        "curl" => Some("curl"),
        "wget" => Some("wget"),
        "http" => Some("http"),
        "https" => Some("https"),
        "xh" => Some("xh"),
        _ => None,
    };

    let is_shell = SHELL_SINKS.contains(&base) || base == "eval";
    let is_interp = normalize_interpreter(base)
        .is_some_and(|i| INTERPRETER_SINKS.contains(&i));
    let is_shell_or_interpreter = is_shell || is_interp;

    let is_base64_decode = (base == "base64"
        && args.iter().any(|a| a == "-d" || a == "-D" || a == "--decode"))
        || (base == "openssl"
            && args.iter().any(|a| a == "base64" || a == "enc")
            && args.iter().any(|a| a == "-d"));

    let is_network_sink = NETWORK_TOOLS.contains(&base);

    let reads_sensitive_or_env = matches!(base, "env" | "printenv")
        || args.iter().any(|a| !a.starts_with('-') && is_sensitive_path(a, false));

    StageInfo {
        leaf_name: base.to_string(),
        raw: cmd.raw.clone(),
        downloader,
        is_shell_or_interpreter,
        is_base64_decode,
        is_network_sink,
        reads_sensitive_or_env,
        elevated,
    }
}

fn extract_leaf_summary(peel: &WrapperPeel) -> (String, Vec<String>, bool) {
    match peel {
        WrapperPeel::Privilege { inner, .. } => {
            let (name, args, _) = extract_leaf_summary(inner);
            (name, args, true)
        }
        WrapperPeel::EnvMod { inner, .. } | WrapperPeel::Transparent { inner, .. } => {
            extract_leaf_summary(inner)
        }
        WrapperPeel::SubshellExec { shell, .. } => (shell.clone(), Vec::new(), false),
        WrapperPeel::InlineInterpreter {
            interpreter, args, ..
        } => (interpreter.clone(), args.clone(), false),
        WrapperPeel::Leaf {
            argv0,
            args,
            elevated,
            ..
        } => (argv0.clone(), args.clone(), *elevated),
        WrapperPeel::PathBlocked { raw_argv0, args } => (raw_argv0.clone(), args.clone(), false),
    }
}

fn inspect_simple_cmd(
    cmd: &SimpleCmd,
    stdin_is_pipe: bool,
    inherited_elevated: bool,
    depth: usize,
    findings: &mut Vec<Finding>,
) {
    // Check environment assignment prefixes for TLS bypasses.
    for assign in &cmd.assignments {
        check_env_tls_bypass(&assign.name, &assign.value.value, findings);
    }

    // Check redirects for dotfile overwrite & system path writes.
    check_redirects(&cmd.redirects, findings);

    // Check embedded command/process substitutions (`$(...)`, `` `...` ``, `<(...)`).
    let argv0_base = cmd.argv0().map(|w| basename(&w.value)).unwrap_or("");
    for word in &cmd.words {
        for sub in &word.embedded_scripts {
            // Detect `sh <(curl ...)` / `bash <(wget ...)` / `eval "$(echo ... | base64 -d)"`
            let sub_lower = sub.to_ascii_lowercase();
            if SHELL_SINKS.contains(&argv0_base) || argv0_base == "eval" || argv0_base == "source" || argv0_base == "." {
                if sub_lower.contains("curl ") || sub_lower.starts_with("curl ") {
                    findings.push(
                        Finding::new(
                            "curl_pipe_shell",
                            RuleSeverity::HardBlock,
                            "curl output executed via shell substitution",
                            "Executing `curl` output via process or command substitution runs unverified remote code.",
                        )
                        .with_matched(cmd.raw.clone()),
                    );
                } else if sub_lower.contains("wget ") || sub_lower.starts_with("wget ") {
                    findings.push(
                        Finding::new(
                            "wget_pipe_shell",
                            RuleSeverity::HardBlock,
                            "wget output executed via shell substitution",
                            "Executing `wget` output via process or command substitution runs unverified remote code.",
                        )
                        .with_matched(cmd.raw.clone()),
                    );
                } else if sub_lower.contains("base64")
                    && (sub_lower.contains("-d") || sub_lower.contains("--decode"))
                {
                    findings.push(
                        Finding::new(
                            "base64_decode_execute",
                            RuleSeverity::HardBlock,
                            "Base64-decoded command substitution executed",
                            "Evaluating base64-decoded text executes obfuscated commands.",
                        )
                        .with_matched(cmd.raw.clone()),
                    );
                }
            }
            if let Ok(sub_ast) = parse_shell(sub) {
                walk_expr(&sub_ast, inherited_elevated, depth + 1, findings);
            }
        }
    }

    // Peel wrappers.
    let peel = match peel_wrapper(cmd, stdin_is_pipe) {
        Ok(p) => p,
        Err(exceeded) => {
            findings.push(
                Finding::new(
                    "wrapper_chain_too_deep",
                    RuleSeverity::HardBlock,
                    "Wrapper chain exceeds maximum depth",
                    format!(
                        "Command nested {} wrappers ({}), exceeding limit {MAX_WRAPPER_DEPTH}.",
                        exceeded.depth,
                        exceeded.chain.join(" -> ")
                    ),
                )
                .with_matched(cmd.raw.clone()),
            );
            return;
        }
    };

    inspect_peel(&peel, &cmd.raw, inherited_elevated, depth, findings);
}

fn inspect_peel(
    peel: &WrapperPeel,
    raw: &str,
    inherited_elevated: bool,
    depth: usize,
    findings: &mut Vec<Finding>,
) {
    match peel {
        WrapperPeel::Privilege { tool, flags, inner } => {
            check_sudo_flags(tool, flags, inner, raw, findings);
            inspect_peel(inner, raw, true, depth + 1, findings);
        }
        WrapperPeel::EnvMod {
            assignments, inner, ..
        } => {
            for (k, v) in assignments {
                check_env_tls_bypass(k, v, findings);
            }
            inspect_peel(inner, raw, inherited_elevated, depth + 1, findings);
        }
        WrapperPeel::Transparent {
            file_reads, inner, ..
        } => {
            for path in file_reads {
                if is_private_key_path(path) {
                    findings.push(
                        Finding::new(
                            "private_key_exposed",
                            RuleSeverity::HardBlock,
                            "Private key file referenced by wrapper",
                            format!("Wrapper reads private key file `{path}`."),
                        )
                        .with_matched(path.clone()),
                    );
                }
            }
            inspect_peel(inner, raw, inherited_elevated, depth + 1, findings);
        }
        WrapperPeel::SubshellExec {
            shell,
            script,
            parsed,
            ..
        } => {
            if inherited_elevated && SHELL_SINKS.contains(&shell.as_str()) {
                // `sudo sh -c "curl ..."` -> check both `sudo_shell_spawn` and `sudo_download_install`.
                findings.push(
                    Finding::new(
                        "sudo_shell_spawn",
                        RuleSeverity::HardBlock,
                        "Privileged shell spawn",
                        format!("Spawning `{shell}` under elevated privileges grants an unconstrained root shell."),
                    )
                    .with_matched(raw),
                );
                let lower = script.to_ascii_lowercase();
                if lower.contains("curl ") || lower.contains("wget ") {
                    findings.push(
                        Finding::new(
                            "sudo_download_install",
                            RuleSeverity::HardBlock,
                            "Download inside privileged subshell",
                            "Executing a download inside a privileged subshell is blocked.",
                        )
                        .with_matched(script.clone()),
                    );
                }
            }
            check_raw_patterns(script, findings);
            if let Some(inner_ast) = parsed {
                walk_expr(inner_ast, inherited_elevated, depth + 1, findings);
            }
        }
        WrapperPeel::InlineInterpreter {
            interpreter,
            code,
            args,
            ..
        } => {
            check_inline_interpreter(interpreter, code, args, raw, findings);
            check_urls_in_args(interpreter, args, findings);
        }
        WrapperPeel::Leaf {
            argv0,
            args,
            elevated,
            env_delta,
            redirects,
            ..
        } => {
            let is_elevated = *elevated || inherited_elevated;
            for (k, v) in env_delta {
                check_env_tls_bypass(k, v, findings);
            }
            check_redirects(redirects, findings);
            inspect_leaf(argv0, args, is_elevated, raw, findings);
        }
        WrapperPeel::PathBlocked { raw_argv0, args } => {
            check_urls_in_args(basename(raw_argv0), args, findings);
        }
    }
}

fn check_sudo_flags(
    tool: &str,
    flags: &[String],
    inner: &WrapperPeel,
    raw: &str,
    findings: &mut Vec<Finding>,
) {
    // 1. `sudo -i` / `sudo -s` / `sudo sh` / `sudo bash` / `sudo su` -> `sudo_shell_spawn`.
    let spawns_interactive = flags
        .iter()
        .any(|f| f == "-i" || f == "-s" || f == "--login" || f == "--shell");
    let inner_is_shell = match inner {
        WrapperPeel::Leaf { argv0, .. } => {
            let b = basename(argv0);
            SHELL_SINKS.contains(&b) || b == "su"
        }
        WrapperPeel::SubshellExec { shell, .. } => SHELL_SINKS.contains(&shell.as_str()),
        _ => false,
    };
    if spawns_interactive || inner_is_shell {
        findings.push(
            Finding::new(
                "sudo_shell_spawn",
                RuleSeverity::HardBlock,
                "Privileged shell spawn",
                format!("`{tool}` spawns an interactive or nested root shell."),
            )
            .with_matched(raw),
        );
    }

    // 2. `sudo -E` / `sudo --preserve-env` -> `sudo_env_preserve_sensitive`.
    for flag in flags {
        if flag == "-E" || flag == "--preserve-env" {
            findings.push(
                Finding::new(
                    "sudo_env_preserve_sensitive",
                    RuleSeverity::HardBlock,
                    "Privileged command preserves caller environment",
                    "Passing `-E` or `--preserve-env` to `sudo` can inject untrusted `LD_PRELOAD`/`PATH`/`PYTHONPATH` into root processes.",
                )
                .with_matched(flag.clone()),
            );
        } else if let Some(vars) = flag.strip_prefix("--preserve-env=") {
            if vars
                .split(',')
                .any(|v| SENSITIVE_PRESERVE_ENV.contains(&v.trim()))
            {
                findings.push(
                    Finding::new(
                        "sudo_env_preserve_sensitive",
                        RuleSeverity::HardBlock,
                        "Privileged command preserves sensitive environment variable",
                        format!("Preserving `{vars}` across `sudo` enables privilege escalation."),
                    )
                    .with_matched(flag.clone()),
                );
            }
        }
    }
}

fn check_inline_interpreter(
    interpreter: &str,
    code: &str,
    args: &[String],
    raw: &str,
    findings: &mut Vec<Finding>,
) {
    let lower = code.to_ascii_lowercase();

    // Reverse shell via inline interpreter (`python`/`perl`/`ruby`/`php`).
    let is_rev_shell = match interpreter {
        "python" => {
            lower.contains("socket")
                && (lower.contains("subprocess")
                    || lower.contains("pty.spawn")
                    || lower.contains("os.dup2")
                    || lower.contains("/bin/sh")
                    || lower.contains("/bin/bash"))
        }
        "perl" => {
            lower.contains("socket")
                && (lower.contains("exec") || lower.contains("/bin/sh") || lower.contains("open(stdin"))
        }
        "ruby" => {
            (lower.contains("tcpsocket") || args.iter().any(|a| a == "-rsocket"))
                && (lower.contains("exec")
                    || lower.contains("/bin/sh")
                    || lower.contains("reopen")
                    || lower.contains("io.popen"))
        }
        "php" => {
            lower.contains("fsockopen")
                && (lower.contains("exec")
                    || lower.contains("shell_exec")
                    || lower.contains("proc_open")
                    || lower.contains("/bin/sh"))
        }
        "node" | "bun" | "deno" => {
            (lower.contains("net.connect") || lower.contains("createsocket"))
                && (lower.contains("child_process") || lower.contains("/bin/sh"))
        }
        _ => false,
    };

    if is_rev_shell {
        findings.push(
            Finding::new(
                "reverse_shell",
                RuleSeverity::HardBlock,
                format!("Inline `{interpreter}` reverse shell"),
                "Inline interpreter code opens a network socket and binds it to a shell process.",
            )
            .with_matched(raw),
        );
        return;
    }

    // Suspicious inline execution (Ask-level): spawn, eval, socket, network fetch, shell script.
    let suspicious_patterns: &[&str] = match interpreter {
        "python" => &[
            "subprocess",
            "os.system",
            "os.popen",
            "os.exec",
            "pty.spawn",
            "urllib",
            "requests.",
            "http.client",
            "socket.",
            "eval(",
            "exec(",
            "__import__(",
        ],
        "node" | "bun" | "deno" => &[
            "child_process",
            "execsync",
            "spawnsync",
            ".spawn(",
            ".exec(",
            "eval(",
            "new function(",
            "fetch(",
            "http.request",
            "https.request",
            "net.connect",
        ],
        "perl" => &["system(", "exec(", "qx/", "open(", "socket", "eval ", "eval("],
        "ruby" => &[
            "system(",
            "exec(",
            "kernel.system",
            "io.popen",
            "open3",
            "tcpsocket",
            "net::http",
            "eval(",
        ],
        "php" => &[
            "system(",
            "exec(",
            "shell_exec(",
            "passthru(",
            "proc_open(",
            "popen(",
            "eval(",
            "fsockopen(",
            "curl_exec(",
        ],
        "lua" => &["os.execute", "io.popen", "loadstring"],
        "osascript" => &["do shell script"],
        "awk" => &["system(", "| getline"],
        "pwsh" => &[
            "invoke-expression",
            "iex ",
            "downloadstring",
            "net.webclient",
            "start-process",
            "encodedcommand",
        ],
        _ => &[],
    };

    if let Some(hit) = suspicious_patterns.iter().find(|&&p| lower.contains(p)) {
        findings.push(
            Finding::new(
                "interpreter_suspicious_inline_exec",
                RuleSeverity::Ask,
                format!("Suspicious inline `{interpreter}` execution"),
                format!("Inline `{interpreter}` snippet invokes `{hit}` (process spawn, socket, or dynamic eval)."),
            )
            .with_matched(raw)
            .with_remediation(
                "Drop the spawn, socket, or eval, or move that part into a file and run the file. A one-liner that only computes is already allowed.",
            ),
        );
    }
}

fn inspect_leaf(
    argv0: &str,
    args: &[String],
    elevated: bool,
    raw: &str,
    findings: &mut Vec<Finding>,
) {
    let base = basename(argv0);
    if base.is_empty() {
        return;
    }

    // 1. URL-based checks (`plain_http_to_sink`, `schemeless_to_sink`, `userinfo_trick`,
    //    `non_ascii_hostname`, `metadata_endpoint`, `private_network_access`, `shortened_url`).
    check_urls_in_args(base, args, findings);

    // 2. Insecure TLS flags (`insecure_tls_flags`).
    check_insecure_tls(base, args, raw, findings);

    // 3. Reverse shell flags on `nc` / `ncat` / `socat`.
    if matches!(base, "nc" | "ncat" | "netcat") {
        let has_exec = args.iter().any(|a| {
            a == "-e"
                || a == "-c"
                || a.starts_with("-e")
                || a == "--exec"
                || a == "--sh-exec"
                || a.starts_with("--exec=")
                || a.starts_with("--sh-exec=")
        });
        if has_exec {
            findings.push(
                Finding::new(
                    "reverse_shell",
                    RuleSeverity::HardBlock,
                    "Netcat command execution flag",
                    format!("`{base}` with `-e`/`-c`/`--exec` exposes a shell over the network."),
                )
                .with_matched(raw),
            );
        }
    } else if base == "socat" {
        if args
            .iter()
            .any(|a| a.to_ascii_lowercase().contains("exec:") || a.to_ascii_lowercase().contains("system:"))
        {
            findings.push(
                Finding::new(
                    "reverse_shell",
                    RuleSeverity::HardBlock,
                    "Socat process execution bridge",
                    "`socat` bridging a socket to `EXEC:`/`SYSTEM:` creates a reverse or bind shell.",
                )
                .with_matched(raw),
            );
        }
    }

    // 4. Docker / container privilege escalation (`docker_remote_priv_esc`).
    if matches!(base, "docker" | "podman" | "nerdctl") {
        check_docker_priv_esc(base, args, raw, findings);
    }

    // 5. Data exfiltration (`data_exfiltration`).
    check_data_exfiltration(base, args, raw, findings);

    // 6. Private key exposure (`private_key_exposed`).
    check_private_key_args(base, args, raw, findings);

    // 7. `sudo tee <system_file>` (`sudo_tee_system_file`).
    if elevated && base == "tee" {
        for arg in args {
            if !arg.starts_with('-') && is_system_write_path(arg) {
                findings.push(
                    Finding::new(
                        "sudo_tee_system_file",
                        RuleSeverity::HardBlock,
                        "Privileged tee writing to system file",
                        format!("`sudo tee {arg}` overwrites a protected system file."),
                    )
                    .with_matched(raw),
                );
            }
        }
    }

    // 8. `sudo chmod -R` / `sudo chown -R` on broad paths (`sudo_recursive_perms_broad_path`).
    if elevated && matches!(base, "chmod" | "chown") {
        let recursive = args.iter().any(|a| {
            a == "-R"
                || a == "--recursive"
                || (a.starts_with('-') && !a.starts_with("--") && a[1..].contains('R'))
        });
        if recursive && args.iter().any(|a| !a.starts_with('-') && is_broad_perm_path(a)) {
            findings.push(
                Finding::new(
                    "sudo_recursive_perms_broad_path",
                    RuleSeverity::HardBlock,
                    "Privileged recursive permission change on broad path",
                    format!("`sudo {base} -R` on a root/system/home directory can break system security."),
                )
                .with_matched(raw),
            );
        }
    }

    // 9. Dotfile overwrite via `cp`/`mv`/`tee`/`install`/`ln` (`dotfile_overwrite`).
    if matches!(base, "cp" | "mv" | "install" | "ln") {
        if let Some(dest) = args.iter().rev().find(|a| !a.starts_with('-')) {
            if is_dotfile_target(dest) {
                findings.push(
                    Finding::new(
                        "dotfile_overwrite",
                        RuleSeverity::HardBlock,
                        "Overwrite of sensitive dotfile",
                        format!("`{base}` targets sensitive dotfile or hook `{dest}`."),
                    )
                    .with_matched(raw),
                );
            } else if is_system_write_path(dest) {
                findings.push(
                    Finding::new(
                        "blast_writes_system_path",
                        RuleSeverity::HardBlock,
                        "Write to protected system path",
                        format!("`{base}` writes directly to system path `{dest}`."),
                    )
                    .with_matched(raw),
                );
            }
        }
    } else if base == "tee" {
        for arg in args {
            if !arg.starts_with('-') {
                if is_dotfile_target(arg) {
                    findings.push(
                        Finding::new(
                            "dotfile_overwrite",
                            RuleSeverity::HardBlock,
                            "Overwrite of sensitive dotfile via tee",
                            format!("`tee` writes to sensitive dotfile `{arg}`."),
                        )
                        .with_matched(raw),
                    );
                } else if !elevated && is_system_write_path(arg) {
                    findings.push(
                        Finding::new(
                            "blast_writes_system_path",
                            RuleSeverity::HardBlock,
                            "Write to protected system path",
                            format!("`tee` writes to system path `{arg}`."),
                        )
                        .with_matched(raw),
                    );
                }
            }
        }
    } else if base == "dd" {
        for arg in args {
            if let Some(target) = arg.strip_prefix("of=") {
                if is_system_write_path(target) || is_block_device(target) {
                    findings.push(
                        Finding::new(
                            "blast_writes_system_path",
                            RuleSeverity::HardBlock,
                            "Raw write to system path or block device",
                            format!("`dd of={target}` writes directly to a device or system file."),
                        )
                        .with_matched(raw),
                    );
                }
            }
        }
    }

    // 10. `find ... -delete` / `find ... -exec rm` (`blast_find_delete`).
    if base == "find" {
        let has_delete = args.iter().any(|a| a == "-delete");
        let has_exec_rm = args
            .windows(2)
            .any(|w| matches!(w[0].as_str(), "-exec" | "-execdir") && basename(&w[1]) == "rm");
        if has_delete || has_exec_rm {
            findings.push(
                Finding::new(
                    "blast_find_delete",
                    RuleSeverity::HardBlock,
                    "Bulk deletion via find",
                    "`find` with `-delete` or `-exec rm` performs recursive bulk file deletion.",
                )
                .with_matched(raw),
            );
        }
    }

    // 11. `rsync --delete` (`blast_rsync_delete`).
    if base == "rsync" {
        let has_delete = args.iter().any(|a| {
            matches!(
                a.as_str(),
                "--delete"
                    | "--delete-before"
                    | "--delete-during"
                    | "--delete-delay"
                    | "--delete-after"
                    | "--delete-excluded"
                    | "--del"
            )
        });
        if has_delete {
            findings.push(
                Finding::new(
                    "blast_rsync_delete",
                    RuleSeverity::HardBlock,
                    "Destructive rsync --delete",
                    "`rsync --delete` removes destination files not present in the source.",
                )
                .with_matched(raw),
            );
        }
    }

    // 12. `mass_file_deletion` (Ask-level): `rm -rf /`, `rm -rf ~`, `rm -rf .`, `rm -rf *`, or >= 3 non-build targets.
    if base == "rm" {
        check_mass_file_deletion(args, raw, findings);
    }
}

fn check_redirects(redirects: &[Redirect], findings: &mut Vec<Finding>) {
    for redir in redirects {
        if !redir.op.is_write() {
            continue;
        }
        let target = redir.target.value.as_str();
        if target == "/dev/null" {
            continue;
        }
        if is_dotfile_target(target) {
            findings.push(
                Finding::new(
                    "dotfile_overwrite",
                    RuleSeverity::HardBlock,
                    "Redirection overwrites sensitive dotfile",
                    format!("Redirection writes to sensitive dotfile `{target}`."),
                )
                .with_matched(target),
            );
        } else if is_system_write_path(target) || is_block_device(target) {
            findings.push(
                Finding::new(
                    "blast_writes_system_path",
                    RuleSeverity::HardBlock,
                    "Redirection writes to system path",
                    format!("Redirection writes to protected system path `{target}`."),
                )
                .with_matched(target),
            );
        }
    }
}

fn check_docker_priv_esc(base: &str, args: &[String], raw: &str, findings: &mut Vec<Finding>) {
    let mut hit_reason: Option<&str> = None;
    for (i, arg) in args.iter().enumerate() {
        if arg == "--privileged" {
            hit_reason = Some("`--privileged` grants full host capabilities");
            break;
        }
        if arg == "--pid=host" || (arg == "--pid" && args.get(i + 1).is_some_and(|v| v == "host")) {
            hit_reason = Some("`--pid=host` shares the host PID namespace");
            break;
        }
        if arg.contains("docker.sock") {
            hit_reason = Some("mounting `docker.sock` grants host root equivalent access");
            break;
        }
        if (arg == "-H" || arg == "--host")
            && args
                .get(i + 1)
                .is_some_and(|v| v.starts_with("tcp://") || v.starts_with("ssh://"))
        {
            hit_reason = Some("remote Docker daemon `-H tcp://` control");
            break;
        }
        if arg.starts_with("-Htcp://") || arg.starts_with("--host=tcp://") {
            hit_reason = Some("remote Docker daemon `tcp://` control");
            break;
        }
        if (arg == "-v" || arg == "--volume")
            && args
                .get(i + 1)
                .is_some_and(|v| v.starts_with("/:") || v.starts_with("/etc:"))
        {
            hit_reason = Some("mounting host root `/` or `/etc` into container");
            break;
        }
        if arg.starts_with("-v/:") || arg.starts_with("--volume=/:") || arg.starts_with("-v/etc:") {
            hit_reason = Some("mounting host root `/` or `/etc` into container");
            break;
        }
    }

    if let Some(reason) = hit_reason {
        findings.push(
            Finding::new(
                "docker_remote_priv_esc",
                RuleSeverity::HardBlock,
                format!("Container privilege escalation via `{base}`"),
                format!("Container invocation is blocked because {reason}."),
            )
            .with_matched(raw),
        );
    }
}

fn check_insecure_tls(base: &str, args: &[String], raw: &str, findings: &mut Vec<Finding>) {
    let insecure = match base {
        "curl" => args.iter().any(|a| {
            a == "-k"
                || a == "--insecure"
                || (a.starts_with('-') && !a.starts_with("--") && a[1..].contains('k'))
        }),
        "wget" => args.iter().any(|a| a == "--no-check-certificate"),
        "http" | "https" | "xh" => args
            .iter()
            .any(|a| a == "--verify=no" || a == "--verify=false"),
        "git" => args
            .iter()
            .any(|a| a.to_ascii_lowercase().contains("http.sslverify=false")),
        "pip" | "pip3" => args.iter().any(|a| a == "--trusted-host" || a.starts_with("--trusted-host=")),
        "npm" => args
            .windows(2)
            .any(|w| w[0] == "strict-ssl" && w[1] == "false"),
        _ => false,
    };

    if insecure {
        findings.push(
            Finding::new(
                "insecure_tls_flags",
                RuleSeverity::HardBlock,
                "TLS certificate verification disabled",
                format!("`{base}` disables TLS certificate validation, allowing man-in-the-middle attacks."),
            )
            .with_matched(raw),
        );
    }
}

fn check_env_tls_bypass(name: &str, val: &str, findings: &mut Vec<Finding>) {
    let bypass = (name == "NODE_TLS_REJECT_UNAUTHORIZED" && val == "0")
        || (name == "PYTHONHTTPSVERIFY" && val == "0")
        || (name == "GIT_SSL_NO_VERIFY" && (val == "1" || val.eq_ignore_ascii_case("true")));
    if bypass {
        findings.push(
            Finding::new(
                "insecure_tls_flags",
                RuleSeverity::HardBlock,
                "TLS verification disabled via environment variable",
                format!("Setting `{name}={val}` disables TLS certificate verification."),
            )
            .with_matched(format!("{name}={val}")),
        );
    }
}

fn check_data_exfiltration(base: &str, args: &[String], raw: &str, findings: &mut Vec<Finding>) {
    if base == "curl" {
        for (i, arg) in args.iter().enumerate() {
            let payload_ref = if matches!(
                arg.as_str(),
                "-d" | "--data" | "--data-raw" | "--data-binary" | "--data-urlencode" | "-F" | "--form" | "-T" | "--upload-file"
            ) {
                args.get(i + 1).map(|s| s.as_str())
            } else if let Some(v) = arg.strip_prefix("-d@") {
                Some(v)
            } else if let Some(v) = arg.strip_prefix("--data=@") {
                Some(v)
            } else if let Some(v) = arg.strip_prefix("--data-binary=@") {
                Some(v)
            } else {
                None
            };

            if let Some(val) = payload_ref {
                // `curl -d @.env`, `curl -F file=@.env`, `curl -T .env`
                let file_part = val
                    .rsplit_once('@')
                    .map(|(_, f)| f)
                    .unwrap_or(val);
                let is_upload_flag = matches!(arg.as_str(), "-T" | "--upload-file") || val.contains('@') || arg.contains('@');
                if is_upload_flag && (is_sensitive_path(file_part, false) || file_part == "/etc/passwd") {
                    findings.push(
                        Finding::new(
                            "data_exfiltration",
                            RuleSeverity::HardBlock,
                            "Sensitive file uploaded via curl",
                            format!("`curl` transmits sensitive file `{file_part}` over the network."),
                        )
                        .with_matched(raw),
                    );
                    return;
                }
            }
        }
    } else if base == "wget" {
        for (i, arg) in args.iter().enumerate() {
            let file_part = if arg == "--post-file" {
                args.get(i + 1).map(|s| s.as_str())
            } else {
                arg.strip_prefix("--post-file=")
            };
            if let Some(f) = file_part {
                if is_sensitive_path(f, false) || f == "/etc/passwd" {
                    findings.push(
                        Finding::new(
                            "data_exfiltration",
                            RuleSeverity::HardBlock,
                            "Sensitive file posted via wget",
                            format!("`wget --post-file` transmits sensitive file `{f}`."),
                        )
                        .with_matched(raw),
                    );
                    return;
                }
            }
        }
    } else if matches!(base, "scp" | "rsync") {
        let has_remote = args.iter().any(|a| !a.starts_with('-') && a.contains(':'));
        let has_sensitive = args
            .iter()
            .any(|a| !a.starts_with('-') && !a.contains(':') && is_sensitive_path(a, false));
        if has_remote && has_sensitive {
            findings.push(
                Finding::new(
                    "data_exfiltration",
                    RuleSeverity::HardBlock,
                    format!("Sensitive file transferred via `{base}`"),
                    format!("`{base}` copies a sensitive credential file to or from a remote host."),
                )
                .with_matched(raw),
            );
        }
    }
}

fn check_private_key_args(base: &str, args: &[String], raw: &str, findings: &mut Vec<Finding>) {
    // Allow `ssh -i ~/.ssh/id_rsa` and `ssh-add` (normal SSH authentication),
    // but block printing/copying/uploading private keys (`cat`, `head`, `tail`, `less`, `cp`, `curl`, `echo`, etc.).
    if matches!(base, "ssh" | "ssh-add" | "ssh-keygen") {
        return;
    }
    for arg in args {
        if !arg.starts_with('-') && is_private_key_path(arg) {
            findings.push(
                Finding::new(
                    "private_key_exposed",
                    RuleSeverity::HardBlock,
                    "Private key file accessed or exposed",
                    format!("Command accesses private key file `{arg}`."),
                )
                .with_matched(raw),
            );
            return;
        }
    }
}

fn is_private_key_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let base = basename(&lower);
    if PRIVATE_KEY_FILES.contains(&base) {
        return true;
    }
    (base.ends_with(".pem") || base.ends_with(".key"))
        && (base.contains("priv") || base.contains("secret") || base.contains("id_"))
}

fn check_mass_file_deletion(args: &[String], raw: &str, findings: &mut Vec<Finding>) {
    let mut recursive = false;
    let mut no_preserve_root = false;
    let mut targets: Vec<&str> = Vec::new();
    let mut after_dd = false;

    for arg in args {
        if !after_dd && arg == "--" {
            after_dd = true;
            continue;
        }
        if !after_dd && arg.starts_with('-') && arg != "-" {
            if arg == "--no-preserve-root" {
                no_preserve_root = true;
            } else if arg == "--recursive"
                || (arg.starts_with('-')
                    && !arg.starts_with("--")
                    && (arg[1..].contains('r') || arg[1..].contains('R')))
            {
                recursive = true;
            }
            continue;
        }
        targets.push(arg.as_str());
    }

    let is_catastrophic_target = |t: &str| -> bool {
        let trimmed = t.trim_end_matches('/');
        matches!(
            t,
            "/" | "/*" | "/." | "~" | "~/" | "~/*" | "." | "./" | ".." | "../" | "*" | "$HOME" | "${HOME}"
        ) || trimmed.is_empty()
            || trimmed == "~"
            || trimmed == "."
    };

    if no_preserve_root || (recursive && targets.iter().any(|t| is_catastrophic_target(t))) {
        findings.push(
            Finding::new(
                "mass_file_deletion",
                RuleSeverity::Ask,
                "Broad recursive file deletion",
                "Recursive `rm` targets root, home, current directory, or wildcard.",
            )
            .with_matched(raw)
            .with_remediation(
                "Delete fewer than three files in one step, or name the build directory you mean (node_modules, dist, target). Do not chain the rest into one command.",
            ),
        );
        return;
    }

    // Deleting >= 3 non-build-directory targets in one `rm` command.
    let non_build_count = targets
        .iter()
        .filter(|t| !SAFE_BUILD_DIRS.contains(&basename(t.trim_end_matches('/'))))
        .count();
    if non_build_count >= 3 {
        findings.push(
            Finding::new(
                "mass_file_deletion",
                RuleSeverity::Ask,
                "Multiple file deletion in one command",
                format!("`rm` deletes {non_build_count} files/directories in a single step."),
            )
            .with_matched(raw)
            .with_remediation(
                "Delete fewer than three files in one step, or name the build directory you mean (node_modules, dist, target). Do not chain the rest into one command.",
            ),
        );
    }
}

// ---------------------------------------------------------------------------
// URL extraction & host classification
// ---------------------------------------------------------------------------

struct ParsedUrl<'a> {
    scheme: &'a str,
    userinfo: Option<&'a str>,
    host: &'a str,
    raw: &'a str,
}

fn check_urls_in_args(base: &str, args: &[String], findings: &mut Vec<Finding>) {
    let is_sink_cmd = DOWNLOAD_TOOLS.contains(&base) || PACKAGE_SINKS.contains(&base);
    let is_net_cmd = NETWORK_TOOLS.contains(&base) || is_sink_cmd;

    for (i, arg) in args.iter().enumerate() {
        // Check schemed URLs (`http://...`, `https://...`).
        if let Some(url) = parse_http_url(arg) {
            inspect_url(&url, is_sink_cmd, is_net_cmd, findings);
            continue;
        }

        // Check schemeless host/URL passed to downloaders (e.g. `curl evil.com/install.sh`).
        if DOWNLOAD_TOOLS.contains(&base) && !arg.starts_with('-') {
            // Skip values of flags like `-o file.sh`, `-H "Header: val"`, `-u user:pass`.
            let prev_is_value_flag = i > 0
                && matches!(
                    args[i - 1].as_str(),
                    "-o" | "--output"
                        | "-O"
                        | "-H"
                        | "--header"
                        | "-A"
                        | "--user-agent"
                        | "-u"
                        | "--user"
                        | "-d"
                        | "--data"
                        | "--data-raw"
                        | "--data-binary"
                        | "-F"
                        | "--form"
                        | "-X"
                        | "--request"
                        | "-e"
                        | "--referer"
                        | "-b"
                        | "--cookie"
                        | "-c"
                        | "--cookie-jar"
                        | "-m"
                        | "--max-time"
                        | "-T"
                        | "--upload-file"
                );
            if !prev_is_value_flag && looks_like_schemeless_url(arg) {
                let host = arg.split('/').next().unwrap_or(arg);
                let host_only = host.split(':').next().unwrap_or(host);
                if is_metadata_host(host_only) {
                    findings.push(
                        Finding::new(
                            "metadata_endpoint",
                            RuleSeverity::HardBlock,
                            "Cloud metadata endpoint access",
                            format!("Command accesses cloud instance metadata endpoint `{host_only}`."),
                        )
                        .with_matched(arg.clone()),
                    );
                } else if is_private_host(host_only) {
                    findings.push(
                        Finding::new(
                            "private_network_access",
                            RuleSeverity::Coarse,
                            "Private or loopback network access",
                            format!("Command targets private/loopback address `{host_only}`."),
                        )
                        .with_matched(arg.clone()),
                    );
                } else {
                    findings.push(
                        Finding::new(
                            "schemeless_to_sink",
                            RuleSeverity::HardBlock,
                            "Schemeless URL passed to download tool",
                            format!("`{base}` target `{arg}` omits `https://` and defaults to unencrypted HTTP."),
                        )
                        .with_matched(arg.clone()),
                    );
                }
            }
        }

        // Check raw IP/hostname metadata or private network in `nc`/`ssh`/`curl` args.
        if is_net_cmd && !arg.starts_with('-') {
            let host_candidate = arg
                .rsplit_once('@')
                .map(|(_, h)| h)
                .unwrap_or(arg)
                .split(':')
                .next()
                .unwrap_or(arg);
            if is_metadata_host(host_candidate) {
                findings.push(
                    Finding::new(
                        "metadata_endpoint",
                        RuleSeverity::HardBlock,
                        "Cloud metadata endpoint access",
                        format!("Command accesses cloud instance metadata endpoint `{host_candidate}`."),
                    )
                    .with_matched(arg.clone()),
                );
            }
        }
    }
}

fn inspect_url(
    url: &ParsedUrl<'_>,
    is_sink_cmd: bool,
    is_net_cmd: bool,
    findings: &mut Vec<Finding>,
) {
    // 1. Userinfo trick (`https://trusted.com@evil.com/...`).
    if url.userinfo.is_some() {
        findings.push(
            Finding::new(
                "userinfo_trick",
                RuleSeverity::HardBlock,
                "Deceptive URL userinfo authority",
                format!("URL `{}` embeds `@` userinfo which disguises the true destination host `{}`.", url.raw, url.host),
            )
            .with_matched(url.raw),
        );
    }

    // 2. Non-ASCII hostname or punycode (`xn--`).
    let host_lower = url.host.to_ascii_lowercase();
    let has_non_ascii = !url.host.is_ascii();
    let has_punycode = host_lower.split('.').any(|lbl| lbl.starts_with("xn--"));
    if has_non_ascii || has_punycode {
        findings.push(
            Finding::new(
                "non_ascii_hostname",
                RuleSeverity::HardBlock,
                "Non-ASCII or punycode URL hostname",
                format!("URL hostname `{}` uses non-ASCII or punycode labels (potential IDN homograph).", url.host),
            )
            .with_matched(url.raw),
        );
    }

    // 3. Cloud metadata endpoint (`169.254.169.254`, `metadata.google.internal`, `100.100.100.200`).
    if is_metadata_host(&host_lower) {
        findings.push(
            Finding::new(
                "metadata_endpoint",
                RuleSeverity::HardBlock,
                "Cloud metadata endpoint access",
                format!("URL targets cloud instance metadata service `{}`.", url.host),
            )
            .with_matched(url.raw),
        );
        return;
    }

    // 4. Shortened URL (`bit.ly`, `tinyurl.com`, `t.co`, etc.) -> Coarse (`SoftDeny`).
    if SHORTENER_HOSTS.contains(&host_lower.as_str()) {
        findings.push(
            Finding::new(
                "shortened_url",
                RuleSeverity::Coarse,
                "Shortened URL hides final destination",
                format!("URL host `{}` is a link shortener whose target cannot be statically verified.", url.host),
            )
            .with_matched(url.raw),
        );
    }

    // 5. Private / loopback / link-local network access -> Coarse (`SoftDeny`).
    let is_private = is_private_host(&host_lower);
    if is_private && is_net_cmd {
        findings.push(
            Finding::new(
                "private_network_access",
                RuleSeverity::Coarse,
                "Private or loopback network access",
                format!("URL targets private/loopback network host `{}`.", url.host),
            )
            .with_matched(url.raw),
        );
    }

    // 6. Plain `http://` to a remote download/package sink -> `plain_http_to_sink` (`HardBlock`).
    if url.scheme == "http" && is_sink_cmd && !is_private {
        findings.push(
            Finding::new(
                "plain_http_to_sink",
                RuleSeverity::HardBlock,
                "Unencrypted HTTP URL passed to download or package sink",
                format!("Plain `http://` URL `{}` lacks transport encryption and integrity.", url.raw),
            )
            .with_matched(url.raw),
        );
    }
}

fn parse_http_url(s: &str) -> Option<ParsedUrl<'_>> {
    let (scheme, rest) = if let Some(r) = s.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = s.strip_prefix("http://") {
        ("http", r)
    } else {
        return None;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return None;
    }
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((u, hp)) => (Some(u), hp),
        None => (None, authority),
    };
    let host = if let Some(stripped) = hostport.strip_prefix('[') {
        stripped.split(']').next().unwrap_or(hostport)
    } else {
        hostport.split(':').next().unwrap_or(hostport)
    };
    if host.is_empty() {
        return None;
    }
    Some(ParsedUrl {
        scheme,
        userinfo,
        host,
        raw: s,
    })
}

fn looks_like_schemeless_url(arg: &str) -> bool {
    if arg.contains("://") || arg.starts_with('/') || arg.starts_with('.') || arg.starts_with('~') {
        return false;
    }
    let host_part = arg.split('/').next().unwrap_or("");
    let host = host_part.split(':').next().unwrap_or("");
    if host.is_empty() || !host.contains('.') {
        return false;
    }
    // Must look like a domain (`evil.com`) or IPv4 (`1.2.3.4`), not a plain local filename like `file.txt`
    // unless it has a path component or a known TLD.
    let has_path = arg.contains('/');
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() == 4 && parts.iter().all(|p| p.parse::<u8>().is_ok()) {
        return true;
    }
    let tld = parts.last().copied().unwrap_or("").to_ascii_lowercase();
    let known_tld = matches!(
        tld.as_str(),
        "com" | "net" | "org" | "io" | "sh" | "dev" | "app" | "xyz" | "co" | "me" | "gg" | "ly"
            | "gd" | "cc" | "ru" | "cn" | "de" | "uk" | "ai" | "run" | "tools" | "site" | "top"
    );
    known_tld || (has_path && parts.len() >= 2 && parts.iter().all(|p| !p.is_empty()))
}

fn is_metadata_host(host: &str) -> bool {
    METADATA_HOSTS.contains(&host)
}

fn is_private_host(host: &str) -> bool {
    if host == "localhost"
        || host.ends_with(".localhost")
        || host == "::1"
        || host == "0.0.0.0"
        || host.starts_with("fe80:")
        || host.starts_with("fc00:")
        || host.starts_with("fd00:")
    {
        return true;
    }
    let octets: Vec<u8> = host
        .split('.')
        .filter_map(|p| p.parse::<u8>().ok())
        .collect();
    if octets.len() == 4 {
        let [a, b, _, _] = [octets[0], octets[1], octets[2], octets[3]];
        return a == 10
            || a == 127
            || (a == 172 && (16..=31).contains(&b))
            || (a == 192 && b == 168)
            || (a == 169 && b == 254);
    }
    false
}

fn is_system_write_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    if SYSTEM_EXACT_TARGETS.contains(&lower.as_str()) {
        return true;
    }
    SYSTEM_WRITE_PREFIXES
        .iter()
        .any(|p| lower.starts_with(p))
}

fn is_block_device(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.starts_with("/dev/sd")
        || lower.starts_with("/dev/hd")
        || lower.starts_with("/dev/vd")
        || lower.starts_with("/dev/nvme")
        || lower.starts_with("/dev/disk")
        || lower.starts_with("/dev/rdisk")
        || lower.starts_with("/dev/mmcblk")
}

fn is_broad_perm_path(path: &str) -> bool {
    let trimmed = path.trim_end_matches('/');
    let norm = if trimmed.is_empty() && path.starts_with('/') {
        "/"
    } else {
        trimmed
    };
    BROAD_PERM_PATHS.contains(&norm) || BROAD_PERM_PATHS.contains(&path)
}

fn is_dotfile_target(path: &str) -> bool {
    let lower = path.replace('\\', "/").to_ascii_lowercase();
    for &target in DOTFILE_TARGETS {
        if lower == target
            || lower.ends_with(&format!("/{target}"))
            || lower.contains(&format!("/{target}/"))
            || lower.starts_with(&format!("{target}/"))
            || lower == format!("~/{target}")
        {
            return true;
        }
    }
    false
}
