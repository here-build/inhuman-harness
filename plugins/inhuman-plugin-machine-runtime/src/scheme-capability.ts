import { EnvCapability } from "@here.build/arrival";
import { AString } from "@here.build/arrival/reflect-internals";
import { invariant } from "@inhuman.tools/harness-commons";
import {
  argsOf,
  callReplTool,
  decodedKeywordsOf,
  filePathExtension,
  fsPath,
  keywordsOf,
  keywordTokenCodec,
  parseSearchOpts,
  replConfiguration,
  restKwargs,
  shellCwd,
  stampFilePath,
  stringOf,
} from "@inhuman.tools/harness-scheme/capability-kit";
import { z } from "zod";

export const machineRuntimeSchemeCapability: EnvCapability = EnvCapability.define("harness/machine-runtime", {
  configuration: replConfiguration,
  extensions: [filePathExtension],
  symbols: (symbol, sz) => ({
    read_file: symbol.native`read_file: read a UTF-8 text file under the project root`(
      {
        input: [sz.string],
        inputRest: { offset: sz.integer.optional(), limit: sz.integer.optional(), lineNumbers: sz.boolean.optional() },
        output: [sz.string],
        requiresConfig: ["host"],
      },
      async function (path, ...rest: unknown[]) {
        invariant(path !== undefined, "read_file: path is required");
        const pathText = stringOf(path);
        const raw = await callReplTool(
          this,
          "read_file",
          argsOf({ path: pathText, ...restKwargs(rest, "read_file") }),
        );
        return stampFilePath(new AString(typeof raw === "string" ? raw : String(raw ?? "")), pathText);
      },
    ),

    list_dir: symbol.rosetta`list_dir: list a directory under the project root`(
      {
        input: [sz.string],
        inputRest: sz.dynamic,
        output: [sz.list(sz.string)],
        requiresConfig: ["host"],
      },
      function (path, ...rest: unknown[]) {
        const { depth } = keywordsOf("list_dir", rest, { depth: sz.integer.optional() });
        return callReplTool(this, "list_dir", argsOf({ path, depth })) as Promise<string[]>;
      },
    ),

    grep: symbol.rosetta`grep: search file contents under the project root`(
      {
        input: [sz.string],
        inputRest: sz.dynamic,
        output: [sz.list(sz.string)],
        requiresConfig: ["host"],
      },
      function (pattern, ...rest: unknown[]) {
        const kwargs = keywordsOf("grep", rest, {
          path: sz.string.optional(),
          glob: sz.string.optional(),
          mode: sz.string.optional(),
          limit: sz.integer.optional(),
          before: sz.integer.optional(),
          after: sz.integer.optional(),
        });
        return callReplTool(this, "grep", argsOf({ pattern, ...kwargs })) as Promise<string[]>;
      },
    ),

    glob: symbol.rosetta`glob: find paths under the project root matching a glob`(
      {
        input: [sz.string],
        inputRest: sz.dynamic,
        output: [sz.list(sz.string)],
        requiresConfig: ["host"],
      },
      function (pattern, ...rest: unknown[]) {
        const opts = parseSearchOpts("glob", rest);
        return callReplTool(this, "glob", argsOf({ pattern, ...opts })) as Promise<string[]>;
      },
    ),

    fff_search: symbol.rosetta`fff_search: find files under the project root by name or intent`(
      {
        input: [sz.string],
        inputRest: sz.dynamic,
        output: [sz.list(sz.string)],
        requiresConfig: ["host"],
      },
      function (query, ...rest: unknown[]) {
        const opts = parseSearchOpts("fff_search", rest);
        return callReplTool(this, "fff_search", argsOf({ query, ...opts })) as Promise<string[]>;
      },
    ),

    write_file: symbol.rosetta`write_file: create a file, or replace one with overwriteExisting`(
      {
        input: [sz.string, sz.string],
        inputRest: sz.union([keywordTokenCodec, sz.boolean, sz.dict({ overwriteExisting: sz.boolean.optional() })]),
        output: [sz.string],
        queries: (path: string) => fsPath(path),
        effects: (path: string) => fsPath(path),
        requiresConfig: ["host", "writable"],
      },
      function (path, content, ...rest: unknown[]) {
        const { overwriteExisting } = decodedKeywordsOf("write_file", rest, {
          overwriteExisting: z.boolean().optional(),
        });
        return callReplTool(this, "write_file", argsOf({ path, content, overwriteExisting })) as Promise<string>;
      },
    ),

    edit_file: symbol.rosetta`edit_file: replace an exact stretch of text in a file`(
      {
        input: [sz.string, sz.string, sz.string],
        inputRest: sz.union([keywordTokenCodec, sz.boolean, sz.dict({ replace_all: sz.boolean.optional() })]),
        output: [sz.string],
        queries: (path: string) => fsPath(path),
        effects: (path: string) => fsPath(path),
        requiresConfig: ["host", "writable"],
      },
      function (path, old_string, new_string, ...rest: unknown[]) {
        const { replace_all } = decodedKeywordsOf("edit_file", rest, { replace_all: z.boolean().optional() });
        return callReplTool(this, "edit_file", argsOf({ path, old_string, new_string, replace_all })) as Promise<string>;
      },
    ),

    shell: symbol.rosetta`shell: run a command in the project workspace`(
      {
        input: [sz.string],
        inputRest: sz.union([
          keywordTokenCodec,
          sz.string,
          sz.integer,
          sz.dict({ cwd: sz.string.optional(), timeoutMs: sz.integer.optional() }),
        ]),
        output: [sz.box],
        queries: (_command: string, ...rest: unknown[]) => [["shell", shellCwd(rest)]],
        effects: (_command: string, ...rest: unknown[]) => [["shell", shellCwd(rest)]],
        requiresConfig: ["host"],
      },
      function (command, ...rest: unknown[]) {
        const kwargs = decodedKeywordsOf("shell", rest, {
          cwd: z.string().optional(),
          timeoutMs: z.number().int().optional(),
        });
        return callReplTool(this, "shell", argsOf({ command, ...kwargs })) as Promise<object>;
      },
    ),
  }),
});
