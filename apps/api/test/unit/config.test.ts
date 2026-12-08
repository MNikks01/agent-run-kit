import { describe, expect, it } from "vitest";
import { loadConfig, loadDemoConfig } from "../../src/config.js";

describe("loadConfig", () => {
  it("applies safe defaults", () => {
    const c = loadConfig({ DATABASE_URL: "postgres://u:p@localhost:5432/db" });
    expect(c).toMatchObject({ PORT: 3000, MAX_EVENTS_PER_RUN: 10_000, SSE_MAX_CLIENTS: 500, CORS_ORIGINS: [] });
    expect(c.SENTRY_DSN).toBeUndefined();
  });
  it("treats empty strings as unset", () => {
    const c = loadConfig({ DATABASE_URL: "postgres://x/db", SENTRY_DSN: "", CORS_ORIGINS: "" });
    expect(c.SENTRY_DSN).toBeUndefined();
    expect(c.CORS_ORIGINS).toEqual([]);
  });
  it("parses the CORS allowlist and rejects non-URLs", () => {
    expect(loadConfig({ DATABASE_URL: "postgres://x/db", CORS_ORIGINS: "https://a.example, https://b.example" }).CORS_ORIGINS).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
    expect(() => loadConfig({ DATABASE_URL: "postgres://x/db", CORS_ORIGINS: "*" })).toThrow(/CORS_ORIGINS/);
  });
  it("fails fast on bad values", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: "postgres://x/db", MAX_EVENTS_PER_RUN: "5" })).toThrow(/MAX_EVENTS_PER_RUN/);
    expect(() => loadConfig({ DATABASE_URL: "postgres://x/db", TRUST_PROXY: "maybe" })).toThrow(/TRUST_PROXY/);
  });
});

describe("loadDemoConfig", () => {
  it("needs an API key and treats an empty Anthropic key as unset", () => {
    expect(() => loadDemoConfig({})).toThrow(/API_KEY/);
    expect(loadDemoConfig({ API_KEY: "ark_x", ANTHROPIC_API_KEY: "" }).ANTHROPIC_API_KEY).toBeUndefined();
  });
});
