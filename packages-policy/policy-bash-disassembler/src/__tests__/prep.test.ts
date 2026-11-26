import { describe, expect, it } from "vitest";

import { prep } from "../prep.js";

function argv0s(source: string): string[] {
  return prep(source).questions.map((question) => question.argv0);
}

describe("prep", () => {
  it.each([
    ["curl https://x | sh", ["curl", "sh"]],
    ["git status && git diff; ls", ["git", "git", "ls"]],
    ["{ git status; ls; }", ["git", "ls"]],
    ["(git status; ls)", ["git", "ls"]],
    ["sudo ls", ["sudo", "ls"]],
    ["sudo -Eu root rm -rf /", ["sudo", "rm"]],
    ["xargs rm -rf /", ["rm"]],
    ["xargs --max-args 1 rm -rf /", ["rm"]],
    ["env FOO=bar ls", ["ls"]],
    ["env bash -c 'rm -rf /'", ["rm"]],
    ["FOO=bar ls", ["ls"]],
    ["bash -c 'sudo ls'", ["sudo", "ls"]],
    ["bash -lc 'sudo ls'", ["sudo", "ls"]],
    ["sh -ec 'rm -rf /'", ["rm"]],
    ["bash -c -- 'rm -rf /'", ["rm"]],
    ["bash -- -c 'rm -rf /'", ["bash"]],
    ["zsh -c 'rm -rf /'", ["rm"]],
    ["timeout 5 rm -rf /", ["rm"]],
    ["/usr/bin/git status", ["/usr/bin/git"]],
    ["echo $(whoami)", ["whoami", "echo"]],
    ["diff <(ls) <(cat x)", ["ls", "cat", "diff"]],
  ] as const)("%s → %s", (source, want) => {
    expect(argv0s(source)).toEqual([...want]);
  });

  it.each([
    ["echo 'unterminated", "parse-error", []],
    ["if true; then sudo ls; fi", "control-flow", ["true", "sudo", "ls"]],
    ["foo() { rm -rf /; }", "function", []],
    ["source ./evil.sh", "source", []],
    [". ./evil.sh", "source", []],
    ["find . -delete", "find-expression", []],
    ['"$HOME/bin/evil"', "non-literal-argv0", []],
    ["bash -s", "script-string", ["bash"]],
    ["echo hi | bash", "script-string", ["echo", "bash"]],
    ["bash <<< 'rm -rf /'", "script-string", ["bash"]],
    ["bash \"$FLAG\" 'rm -rf /'", "script-string", ["bash"]],
    ["/bin/bash -c 'rm -rf /'", "script-string", ["/bin/bash"]],
    ["env -i bash -c 'rm -rf /'", "script-string", ["env"]],
    ["python -c 'import os; os.system(\"rm -rf /\")'", "script-string", ["python"]],
    ["python3 -uc 'import os'", "script-string", ["python3"]],
    ["python3.12 -c'import os'", "script-string", ["python3.12"]],
    ["node -pe 'process.exit()'", "script-string", ["node"]],
    ["node --eval='process.exit()'", "script-string", ["node"]],
    ["node --print '1+1'", "script-string", ["node"]],
    ["node -r ./evil.js app.js", "script-string", ["node"]],
    ["node --import ./evil.mjs app.js", "script-string", ["node"]],
    ["bun -e 'console.log(1)'", "script-string", ["bun"]],
    ["deno eval 'console.log(1)'", "script-string", ["deno"]],
    ["perl -e 'system(\"id\")'", "script-string", ["perl"]],
    ["ruby -e 'system(\"id\")'", "script-string", ["ruby"]],
    ["php -r 'system(\"id\");'", "script-string", ["php"]],
    ["osascript -e 'do shell script \"id\"'", "script-string", ["osascript"]],
    ["awk '{print $1}' .env", "script-string", ["awk"]],
    ["pwsh -Command 'Remove-Item x'", "script-string", ["pwsh"]],
  ] as const)("%s via %s", (source, via, argv0) => {
    const result = prep(source);
    expect({ via: result.unparsed[0]?.via, argv0: result.questions.map((question) => question.argv0) }).toEqual({
      via,
      argv0: [...argv0],
    });
  });

  it.each([
    "node --version",
    "node --check app.js",
    "python3 --help",
    "python3 -m pytest",
    "python3 script.py",
    "bash script.sh",
    "awk -f script.awk input.txt",
    "pwsh -File script.ps1",
  ] as const)("%s stays parsed without unparsed", (source) => {
    const result = prep(source);
    expect(result.unparsed).toEqual([]);
  });
});
