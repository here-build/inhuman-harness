import { describe, expect, it, vi } from "vitest";

import {
  detectGoogleCloudKeyMismatch,
  GOOGLE_CLOUD_DISABLED_API_ERROR,
  GOOGLE_CLOUD_VERTEX_KEY_ERROR,
} from "../google-key-mismatch.js";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

describe("detectGoogleCloudKeyMismatch", () => {
  it("ignores non-Google hosts", async () => {
    const fetchImpl = vi.fn();
    await expect(
      detectGoogleCloudKeyMismatch({
        baseUrl: "https://api.openai.com/v1",
        status: 401,
        body: "unauthorized",
        apiKey: "AQ.secret",
        fetchImpl,
      }),
    ).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("detects GCP disabled Generative Language API from response body", async () => {
    const fetchImpl = vi.fn();
    await expect(
      detectGoogleCloudKeyMismatch({
        baseUrl: GEMINI_BASE_URL,
        status: 403,
        body: '{"error":{"status":"PERMISSION_DENIED","details":[{"reason":"API_KEY_SERVICE_BLOCKED"}]}}',
        apiKey: "AIzaSyTestKey",
        fetchImpl,
      }),
    ).resolves.toBe(GOOGLE_CLOUD_DISABLED_API_ERROR);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("detects Vertex AI Express Mode keys (AQ.) and GCP OAuth tokens (ya29.) without probing", async () => {
    const fetchImpl = vi.fn();
    await expect(
      detectGoogleCloudKeyMismatch({
        baseUrl: GEMINI_BASE_URL,
        status: 400,
        body: "Invalid Auth key.",
        apiKey: "AQ.Ab8RN6Example",
        fetchImpl,
      }),
    ).resolves.toBe(GOOGLE_CLOUD_VERTEX_KEY_ERROR);
    await expect(
      detectGoogleCloudKeyMismatch({
        baseUrl: GEMINI_BASE_URL,
        status: 401,
        body: "unauthorized",
        apiKey: "ya29.ExampleToken",
        fetchImpl,
      }),
    ).resolves.toBe(GOOGLE_CLOUD_VERTEX_KEY_ERROR);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("detects Vertex AI key via aiplatform probe when it returns 400 validation error", async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":{"code":400}}', { status: 400 }));
    await expect(
      detectGoogleCloudKeyMismatch({
        baseUrl: GEMINI_BASE_URL,
        status: 403,
        body: "permission denied",
        apiKey: "AIzaSyVertexKey",
        fetchImpl,
      }),
    ).resolves.toBe(GOOGLE_CLOUD_VERTEX_KEY_ERROR);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns undefined when aiplatform probe also rejects the key", async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":{"code":401}}', { status: 401 }));
    await expect(
      detectGoogleCloudKeyMismatch({
        baseUrl: GEMINI_BASE_URL,
        status: 400,
        body: "Please pass a valid API key",
        apiKey: "AIzaSyBrokenKey",
        fetchImpl,
      }),
    ).resolves.toBeUndefined();
  });
});
