/**
 * Managed native `safetensors` ML worker (`Metal` MPS / `CUDA` / CPU) provisioned in
 * `~/.harness/runtimes/ml/` via `uv` and serving `/v1/embeddings` + `/v1/decisions`.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve as resolvePath } from "node:path";

import { assertDiskHeadroom, ESTIMATED_ML_RUNTIME_BYTES } from "./disk-guard.js";

const WORKER_PY_SOURCE = `#!/usr/bin/env python3
import json
import math
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import torch
from transformers import AutoModel, AutoTokenizer, pipeline

LOCK = threading.Lock()
EMBED_CACHE = {}
DECISION_CACHE = {}


def pick_device() -> str:
    if torch.cuda.is_available():
        return "cuda"
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        return "mps"
    return "cpu"


DEVICE = pick_device()


def resolve_pooling_mode(model_path: str) -> str:
    pool_cfg = os.path.join(model_path, "1_Pooling", "config.json")
    if os.path.isfile(pool_cfg):
        try:
            with open(pool_cfg, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            mode = str(data.get("pooling_mode", "")).lower()
            if "last" in mode:
                return "last"
            if "cls" in mode or data.get("pooling_mode_cls_token") is True:
                return "cls"
            if "mean" in mode or data.get("pooling_mode_mean_tokens") is True:
                return "mean"
        except Exception:
            pass
    lower = model_path.lower()
    if any(k in lower for k in ("qwen3", "f2llm", "harrier", "frida-embeddings-v2")):
        return "last"
    if "frida" in lower:
        return "cls"
    return "mean"


def load_embedder(model_path: str):
    with LOCK:
        if model_path in EMBED_CACHE:
            return EMBED_CACHE[model_path]
        dtype = torch.bfloat16 if DEVICE in ("cuda", "mps") else torch.float32
        tok = AutoTokenizer.from_pretrained(model_path, trust_remote_code=True)
        mdl = AutoModel.from_pretrained(model_path, trust_remote_code=True, dtype=dtype)
        if hasattr(mdl, "language_model") and not hasattr(mdl, "encoder"):
            # Multimodal wrapper (e.g. Qwen3.5 VL joint checkpoint): text tower is language_model
            mdl = mdl.language_model
        mdl.to(DEVICE)
        mdl.eval()
        mode = resolve_pooling_mode(model_path)
        EMBED_CACHE[model_path] = (tok, mdl, mode)
        return tok, mdl, mode


def run_embeddings(model_path: str, inputs: list[str], dimensions: int | None):
    tok, mdl, mode = load_embedder(model_path)
    encoded = tok(inputs, padding=True, truncation=True, max_length=8192, return_tensors="pt")
    encoded = {k: v.to(DEVICE) for k, v in encoded.items()}
    with torch.no_grad():
        out = mdl(**encoded)
        hidden = out.last_hidden_state
        mask = encoded["attention_mask"]
        if mode == "last":
            left_padded = (mask[:, -1].sum() == mask.shape[0])
            if left_padded:
                pooled = hidden[:, -1]
            else:
                seq_lengths = mask.sum(dim=1) - 1
                batch_idx = torch.arange(hidden.shape[0], device=hidden.device)
                pooled = hidden[batch_idx, seq_lengths]
        elif mode == "cls":
            pooled = hidden[:, 0]
        else:
            expanded = mask.unsqueeze(-1).expand(hidden.size()).float()
            pooled = (hidden.float() * expanded).sum(dim=1) / torch.clamp(expanded.sum(dim=1), min=1e-9)
        vecs = pooled.float()
        if dimensions is not None and 0 < dimensions < vecs.shape[-1]:
            vecs = vecs[:, :dimensions]
        vecs = torch.nn.functional.normalize(vecs, p=2, dim=-1)
        return vecs.cpu().tolist()


def load_decider(model_path: str):
    with LOCK:
        if model_path in DECISION_CACHE:
            return DECISION_CACHE[model_path]
        dev = 0 if DEVICE == "cuda" else (torch.device("mps") if DEVICE == "mps" else -1)
        dec = pipeline("decision", model=model_path, trust_remote_code=True, dtype="auto", device=dev)
        DECISION_CACHE[model_path] = dec
        return dec


def run_decisions(model_path: str, state: str, images: list[str] | None, questions: dict):
    dec = load_decider(model_path)
    req = {"state": state, "questions": questions}
    if images:
        req["images"] = images
    raw = dec(req)
    answers = {}
    for key, q in questions.items():
        ans = raw.get(key, {})
        qtype = q.get("type")
        if qtype == "choice":
            answers[key] = {
                "type": "choice",
                "choice": str(ans.get("choice", "")),
                "probabilities": {str(k): float(v) for k, v in (ans.get("probabilities") or {}).items()},
                "confidence": float(ans.get("confidence", 0.0)),
            }
        elif qtype == "noul":
            probs = ans.get("probabilities") or {}
            answers[key] = {
                "type": "noul",
                "noul": bool(ans.get("noul", False)),
                "probabilities": {
                    "true": float(probs.get("true", probs.get(True, 0.0))),
                    "false": float(probs.get("false", probs.get(False, 0.0))),
                },
                "confidence": float(ans.get("confidence", 0.0)),
            }
        elif qtype == "score":
            answers[key] = {
                "type": "score",
                "score": float(ans.get("score", 0.0)),
                "probabilities": {str(k): float(v) for k, v in (ans.get("probabilities") or {}).items()},
                "confidence": float(ans.get("confidence", 0.0)),
            }
        elif qtype == "ranking":
            cands = q.get("candidates") or []
            criteria = {str(i): c for i, c in enumerate(cands)}
            sub = dec({"state": state, "questions": {"r": {"type": "choice", "instructions": q["instructions"], "criteria": criteria}}})
            probs = (sub.get("r") or {}).get("probabilities") or {}
            answers[key] = {
                "type": "ranking",
                "scores": [float(probs.get(str(i), 0.0)) for i in range(len(cands))],
            }
    return answers


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def _send(self, status: int, body: dict):
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/v1/health":
            self._send(200, {"ok": True, "device": DEVICE})
            return
        if self.path == "/v1/models":
            loaded = sorted(set(list(EMBED_CACHE.keys()) + list(DECISION_CACHE.keys())))
            self._send(200, {"data": [{"id": m} for m in loaded]})
            return
        self._send(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
        try:
            if self.path == "/v1/embeddings":
                model_path = str(payload["model"])
                raw_in = payload["input"]
                inputs = [raw_in] if isinstance(raw_in, str) else list(raw_in)
                dims = payload.get("dimensions")
                vecs = run_embeddings(model_path, inputs, int(dims) if dims else None)
                self._send(200, {
                    "model": model_path,
                    "data": [{"index": i, "embedding": v} for i, v in enumerate(vecs)],
                })
                return
            if self.path == "/v1/decisions":
                model_path = str(payload["model"])
                answers = run_decisions(
                    model_path,
                    str(payload.get("state", "")),
                    payload.get("images"),
                    payload.get("questions") or {},
                )
                self._send(200, {"model": model_path, "answers": answers})
                return
            self._send(404, {"error": "not found"})
        except Exception as exc:
            self._send(500, {"error": str(exc)})


if __name__ == "__main__":
    port = int(sys.argv[1])
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"READY http://127.0.0.1:{port} device={DEVICE}", flush=True)
    server.serve_forever()
`;

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (address == null || typeof address === "string") {
        srv.close();
        reject(new Error("Failed to allocate loopback port"));
        return;
      }
      const { port } = address;
      srv.close((err) => {
        if (err != null) reject(err);
        else resolve(port);
      });
    });
  });
}

export function ensureUvMlRuntime(options: {
  readonly runtimeRoot: string;
  readonly availableBytesOverride?: number;
}): { readonly pythonBin: string; readonly workerScript: string } {
  const root = resolvePath(options.runtimeRoot);
  const readySentinel = join(root, ".ready");
  const workerScript = join(root, "worker.py");
  const venvDir = join(root, "venv");
  const pythonBin =
    process.platform === "win32" ? join(venvDir, "Scripts", "python.exe") : join(venvDir, "bin", "python");

  mkdirSync(root, { recursive: true });
  writeFileSync(workerScript, WORKER_PY_SOURCE, { mode: 0o755 });

  if (existsSync(readySentinel) && existsSync(pythonBin)) {
    return { pythonBin, workerScript };
  }

  assertDiskHeadroom({
    targetPath: root,
    requiredBytes: ESTIMATED_ML_RUNTIME_BYTES,
    label: "local Metal/CUDA ML runtime",
    availableBytesOverride: options.availableBytesOverride,
  });

  const uvProbe = spawnSync("uv", ["--version"], { encoding: "utf8" });
  if (uvProbe.status !== 0) {
    throw new Error(
      "Local native safetensors runtime requires `uv` on PATH to bootstrap an isolated Metal/CUDA environment (`curl -LsSf https://astral.sh/uv/install.sh | sh`), or connect via remote API.",
    );
  }

  if (!existsSync(pythonBin)) {
    const venvRes = spawnSync("uv", ["venv", "--python", "3.12", venvDir], { encoding: "utf8" });
    if (venvRes.status !== 0) {
      throw new Error(`uv venv bootstrap failed: ${venvRes.stderr || venvRes.stdout}`);
    }
  }

  const pipRes = spawnSync(
    "uv",
    [
      "pip",
      "install",
      "--python",
      pythonBin,
      "transformers>=5.24.1",
      "accelerate",
      "torch",
      "torchvision",
      "safetensors",
      "pillow",
      "sentencepiece",
    ],
    { encoding: "utf8" },
  );
  if (pipRes.status !== 0) {
    throw new Error(`uv pip install for ML runtime failed: ${pipRes.stderr || pipRes.stdout}`);
  }

  writeFileSync(readySentinel, `${new Date().toISOString()}\n`);
  return { pythonBin, workerScript };
}

export class LocalMlWorkerHost implements Disposable {
  readonly #runtimeRoot: string;
  #child: ChildProcess | null = null;
  #baseUrl: string | null = null;
  #starting: Promise<string> | null = null;

  constructor(runtimeRoot: string) {
    this.#runtimeRoot = resolvePath(runtimeRoot);
  }

  async ensureStarted(options?: { readonly availableBytesOverride?: number }): Promise<string> {
    if (this.#baseUrl !== null && this.#child !== null && this.#child.exitCode === null) {
      return this.#baseUrl;
    }
    if (this.#starting !== null) return this.#starting;
    this.#starting = this.#spawnWorker(options?.availableBytesOverride).finally(() => {
      this.#starting = null;
    });
    return this.#starting;
  }

  async #spawnWorker(availableBytesOverride?: number): Promise<string> {
    const { pythonBin, workerScript } = ensureUvMlRuntime({
      runtimeRoot: this.#runtimeRoot,
      availableBytesOverride,
    });
    const port = await allocateLoopbackPort();
    const child = spawn(pythonBin, [workerScript, String(port)], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
    child.unref();

    await new Promise<void>((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error(`Local ML worker timed out starting: ${stderr}`));
      }, 30_000);
      timer.unref();

      child.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("READY ")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Local ML worker exited early (${String(code)}): ${stderr}`));
      });
    });

    this.#child = child;
    this.#baseUrl = `http://127.0.0.1:${port}/v1`;
    return this.#baseUrl;
  }

  stop(): void {
    if (this.#child !== null) {
      this.#child.kill("SIGTERM");
      this.#child = null;
    }
    this.#baseUrl = null;
  }

  [Symbol.dispose](): void {
    this.stop();
  }
}
