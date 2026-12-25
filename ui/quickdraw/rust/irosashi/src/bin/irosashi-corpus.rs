use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

use irosashi::corpus_tools::{build_corpus_from_source, verify_corpus_blob};

fn default_corpus_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("assets/corpus.bin")
}

fn default_arrival_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../qd/src/arrival.tmLanguage.json")
}

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    let mut source_dir: Option<PathBuf> = None;
    let mut out_path = default_corpus_path();
    let mut arrival_path = default_arrival_path();
    let mut verify_only = false;

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--verify" => verify_only = true,
            "--source" => match args.next() {
                Some(v) => source_dir = Some(PathBuf::from(v)),
                None => {
                    eprintln!("missing argument for --source");
                    return ExitCode::FAILURE;
                }
            },
            "--out" => match args.next() {
                Some(v) => out_path = PathBuf::from(v),
                None => {
                    eprintln!("missing argument for --out");
                    return ExitCode::FAILURE;
                }
            },
            "--arrival" => match args.next() {
                Some(v) => arrival_path = PathBuf::from(v),
                None => {
                    eprintln!("missing argument for --arrival");
                    return ExitCode::FAILURE;
                }
            },
            other => {
                eprintln!("unknown argument: {other}");
                return ExitCode::FAILURE;
            }
        }
    }

    if let Some(source) = source_dir
        && !verify_only
    {
        match build_corpus_from_source(&source, &arrival_path).and_then(|blob| {
            let stats = verify_corpus_blob(&blob)?;
            fs::write(&out_path, &blob).map_err(|err| irosashi::Error::Io(err.to_string()))?;
            Ok((blob.len(), stats))
        }) {
            Ok((len, (grammars, themes))) => {
                println!(
                    "Built {len} bytes ({grammars} grammars, {themes} themes) -> {}",
                    out_path.display()
                );
                return ExitCode::SUCCESS;
            }
            Err(err) => {
                eprintln!("irosashi-corpus build failed: {err}");
                return ExitCode::FAILURE;
            }
        }
    }

    match fs::read(&out_path)
        .map_err(|err| irosashi::Error::Io(err.to_string()))
        .and_then(|blob| {
        let (grammars, themes) = verify_corpus_blob(&blob)?;
        Ok((blob.len(), grammars, themes))
    }) {
        Ok((len, grammars, themes)) => {
            println!(
                "Verified {} ({len} bytes, {grammars} grammars, {themes} themes)",
                out_path.display()
            );
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("irosashi-corpus verify failed: {err}");
            ExitCode::FAILURE
        }
    }
}
