import { expect, test } from "vitest";

import { resolveQdBinary } from "../rust-present.js";

const CARGO = "cargo build --release --manifest-path ui/quickdraw/rust/qd/Cargo.toml";

function resolveWith(opts: {
  prebuiltExists?: boolean;
  prebuiltExecutable?: boolean;
  devExists?: boolean;
  devExecutable?: boolean;
  missingPackage?: boolean;
  platform?: string;
  arch?: string;
}): string {
  const platform = opts.platform ?? "darwin";
  const arch = opts.arch ?? "arm64";
  const dir = `/pkg/qd-${platform}-${arch}`;
  return resolveQdBinary({
    platform,
    arch,
    devBinary: "/repo/target/release/qd",
    resolvePackageJson: (spec) => {
      if (opts.missingPackage || spec !== `@inhuman.tools/qd-${platform}-${arch}/package.json`) {
        throw new Error("MODULE_NOT_FOUND");
      }
      return `${dir}/package.json`;
    },
    exists: (file) => {
      if (file === `${dir}/qd`) return opts.prebuiltExists ?? false;
      if (file === "/repo/target/release/qd") return opts.devExists ?? false;
      return false;
    },
    executable: (file) => {
      if (file === `${dir}/qd`) return opts.prebuiltExecutable ?? false;
      if (file === "/repo/target/release/qd") return opts.devExecutable ?? false;
      return false;
    },
  });
}

test("qd package resolution follows platform and arch", () => {
  expect(resolveWith({ platform: "darwin", arch: "arm64", prebuiltExists: true, prebuiltExecutable: true })).toBe(
    "/pkg/qd-darwin-arm64/qd",
  );
  expect(resolveWith({ platform: "linux", arch: "x64", prebuiltExists: true, prebuiltExecutable: true })).toBe(
    "/pkg/qd-linux-x64/qd",
  );
});

test("an executable prebuilt wins over the repo build", () => {
  expect(
    resolveWith({
      prebuiltExists: true,
      prebuiltExecutable: true,
      devExists: true,
      devExecutable: true,
    }),
  ).toBe("/pkg/qd-darwin-arm64/qd");
});

test("a missing optional package falls through to the repo build", () => {
  expect(resolveWith({ missingPackage: true, devExists: true, devExecutable: true })).toBe("/repo/target/release/qd");
});

test("a prebuilt that is not executable falls through to the repo build", () => {
  expect(
    resolveWith({
      prebuiltExists: true,
      prebuiltExecutable: false,
      devExists: true,
      devExecutable: true,
    }),
  ).toBe("/repo/target/release/qd");
});

test("no binary names the package and the cargo command", () => {
  expect(() => resolveWith({ missingPackage: true })).toThrow(CARGO);
  expect(() => resolveWith({ missingPackage: true })).toThrow("@inhuman.tools/qd-darwin-arm64");
  expect(() => resolveWith({ missingPackage: true })).toThrow("/repo/target/release/qd");
});
