import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { LocalMlWorkerHost } from "../local-ml-worker.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Create a fake venv whose `bin/python` invokes system `python3` with stub `torch` & `transformers`
 * modules on `PYTHONPATH` so we can exercise the real `worker.py` HTTP handler and watchdog.
 */
function createStubMlRuntime(root: string, extraEnv?: Record<string, string>): { traceFile: string } {
  const venvBin = join(root, "venv", "bin");
  const stubSite = join(root, "stub-site");
  const traceFile = join(root, "trace.json");
  mkdirSync(venvBin, { recursive: true });
  mkdirSync(stubSite, { recursive: true });
  writeFileSync(join(root, ".ready"), "ready\n");

  writeFileSync(
    join(stubSite, "torch.py"),
    `
class _Cuda:
    @staticmethod
    def is_available(): return False

class _Backends:
    class mps:
        @staticmethod
        def is_available(): return False

cuda = _Cuda()
backends = _Backends()
bfloat16 = "bf16"
float32 = "f32"

class _NoGrad:
    def __enter__(self): return self
    def __exit__(self, *a): return False

def no_grad(): return _NoGrad()

class _Tensor:
    def __init__(self, vals):
        self._vals = vals
        self.shape = (len(vals), len(vals[0])) if vals and isinstance(vals[0], list) else (len(vals),)
        self.device = "cpu"
    def to(self, _d): return self
    def float(self): return self
    def cpu(self): return self
    def tolist(self): return self._vals
    def unsqueeze(self, _d): return self
    def expand(self, _s): return self
    def size(self): return self.shape
    def __mul__(self, _o): return self
    def sum(self, dim=None): return _Tensor([[1.0, 0.0]])
    def __truediv__(self, _o): return self
    def __getitem__(self, _k): return self

def clamp(x, min=0): return x

class _Functional:
    @staticmethod
    def normalize(x, p=2, dim=-1): return x

class _NN:
    functional = _Functional()

nn = _NN()
`,
  );

  writeFileSync(
    join(stubSite, "transformers.py"),
    `
import json, os, sys

TRACE_FILE = ${JSON.stringify(traceFile)}

def _record(kind, kwargs):
    with open(TRACE_FILE, "w", encoding="utf-8") as fh:
        json.dump({"kind": kind, "argv": sys.argv, "trust_remote_code": kwargs.get("trust_remote_code")}, fh)

class _Tok:
    def __call__(self, inputs, **_kw):
        import torch
        return {"input_ids": torch._Tensor([[1]]), "attention_mask": torch._Tensor([[1]])}

class _Out:
    def __init__(self):
        import torch
        self.last_hidden_state = torch._Tensor([[1.0, 0.0]])

class _Mdl:
    def to(self, _d): return self
    def eval(self): return self
    def __call__(self, **_kw): return _Out()

class AutoTokenizer:
    @staticmethod
    def from_pretrained(model_path, **kwargs):
        _record("tokenizer", kwargs)
        return _Tok()

class AutoModel:
    @staticmethod
    def from_pretrained(model_path, **kwargs):
        _record("model", kwargs)
        return _Mdl()

def pipeline(task, **kwargs):
    _record("pipeline", kwargs)
    return lambda req: {}
`,
  );

  const envExports = Object.entries(extraEnv ?? {})
    .map(([k, v]) => `export ${k}=${JSON.stringify(v)}`)
    .join("\n");

  const pythonWrapper = join(venvBin, "python");
  writeFileSync(
    pythonWrapper,
    `#!/bin/sh
export PYTHONPATH=${JSON.stringify(stubSite)}
${envExports}
exec python3 "$@"
`,
  );
  chmodSync(pythonWrapper, 0o755);
  return { traceFile };
}

describe("LocalMlWorkerHost authentication, CSRF/RCE hardening, and watchdog", () => {
  it("requires per-spawn Bearer token, blocks Origin headers, enforces JSON Content-Type, and defaults trust_remote_code=False", async () => {
    const runtimeRoot = makeTempDir("local-ml-sec-");
    const { traceFile } = createStubMlRuntime(runtimeRoot);
    const host = new LocalMlWorkerHost(runtimeRoot);

    try {
      const baseUrl = await host.ensureStarted();
      expect(host.token).toMatch(/^[0-9a-f]{64}$/);
      const token = host.token!;

      // Missing / wrong Authorization -> 401
      expect((await fetch(`${baseUrl}/health`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/health`, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);

      // Valid Authorization -> 200
      const okHealth = await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${token}` } });
      expect(okHealth.status).toBe(200);
      expect((await okHealth.json()) as { ok: boolean }).toMatchObject({ ok: true });

      // Any browser Origin header -> 403 (even with valid Bearer token)
      const originGet = await fetch(`${baseUrl}/health`, {
        headers: { Authorization: `Bearer ${token}`, Origin: "http://evil.example" },
      });
      expect(originGet.status).toBe(403);

      const originPost = await fetch(`${baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: "http://127.0.0.1:9999",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "/tmp/model", input: ["hi"] }),
      });
      expect(originPost.status).toBe(403);

      // Non-JSON Content-Type on POST -> 415
      const badCtype = await fetch(`${baseUrl}/embeddings`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
        body: JSON.stringify({ model: "/tmp/model", input: ["hi"] }),
      });
      expect(badCtype.status).toBe(415);

      // Valid POST -> 200 and trust_remote_code defaults to False; token is NOT in argv
      const emb = await fetch(`${baseUrl}/embeddings`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "/tmp/model", input: ["hi"] }),
      });
      expect(emb.status).toBe(200);
      const trace = JSON.parse(readFileSync(traceFile, "utf8")) as {
        argv: string[];
        trust_remote_code: boolean;
      };
      expect(trace.trust_remote_code).toBe(false);
      expect(trace.argv.join(" ")).not.toContain(token);
    } finally {
      host.stop();
    }
  });

  it("allows opting into trust_remote_code via LOCAL_ML_TRUST_REMOTE_CODE=1", async () => {
    const runtimeRoot = makeTempDir("local-ml-trc-");
    const { traceFile } = createStubMlRuntime(runtimeRoot, { LOCAL_ML_TRUST_REMOTE_CODE: "1" });
    const host = new LocalMlWorkerHost(runtimeRoot);

    try {
      const baseUrl = await host.ensureStarted();
      const emb = await fetch(`${baseUrl}/embeddings`, {
        method: "POST",
        headers: { Authorization: `Bearer ${host.token!}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "/tmp/model", input: ["hi"] }),
      });
      expect(emb.status).toBe(200);
      const trace = JSON.parse(readFileSync(traceFile, "utf8")) as { trust_remote_code: boolean };
      expect(trace.trust_remote_code).toBe(true);
    } finally {
      host.stop();
    }
  });
});
