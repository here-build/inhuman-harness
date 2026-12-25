/**
 * Path stamp on a `read_file` string. Backed by Arrival's `ValueExtension`
 * (`drop-on-derive`) so the stamp survives crossing the Rust/Wasm boundary on
 * identity, preserves through `withProvenance`, and drops on string derivation
 * (`string-append`, `substring`, …).
 */
import { ValueExtension } from "@here.build/arrival";
import { AString } from "@here.build/arrival/reflect-internals";

class FilePathString extends AString {
  readonly filePath: string;

  constructor(base: AString | string, filePath: string) {
    if (base instanceof AString) {
      super(base.valueOf(), base.provenance, base.getLocation());
    } else {
      super(String(base));
    }
    this.filePath = filePath;
  }

  override withProvenance(p: ReadonlySet<number>): AString {
    return filePathExtension.materialize(super.withProvenance(p), this.filePath);
  }
}

export const filePathExtension = ValueExtension.define<AString, string, FilePathString>("harness/file-path", {
  base: AString,
  facade: FilePathString,
  propagation: "drop-on-derive",
});

export function stampFilePath(value: AString, path: string): AString {
  return filePathExtension.materialize(value, path);
}

export function filePathOf(value: unknown): string | undefined {
  return value instanceof FilePathString ? value.filePath : undefined;
}
