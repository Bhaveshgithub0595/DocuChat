import { afterAll, beforeEach } from "vitest";
import { config } from "../config.js";
import { fakeGemini } from "./fakeGemini.js";

// Every test file talks to a local fake of the Gemini HTTP API, never to the real service.
// This runs before the test file is loaded, so files that snapshot `config` keep these values.
await fakeGemini.start();
Object.assign(config, {
  geminiApiKey: "test-key-not-real",
  geminiBaseUrl: fakeGemini.url,
  geminiTimeoutMs: 5000,
  geminiRetryInitialDelaySec: 0.05,
  geminiRetryMaxDelaySec: 0.2,
  // Background embedding pacing/backoff, scaled down so tests run in milliseconds.
  embedMinGapMs: 5,
  embedMaxGapMs: 40,
  embedRetryBaseMs: 20,
  embedRetryMaxMs: 100,
  embedInlineWaitMs: 400,
});

beforeEach(() => {
  fakeGemini.reset();
});
afterAll(async () => {
  await fakeGemini.stop();
});
