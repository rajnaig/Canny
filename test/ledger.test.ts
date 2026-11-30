import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { decideStop } from "../src/hook.js";
import { append, read, sessionFile, sessionsDir, summarize, type Entry } from "../src/ledger.js";

describe("sessionFile", () => {
  // The session id comes from the hook payload, so it must never choose where the ledger lands.
  it.each(["../../escape", "/etc/passwd", "a/b\\c", "..", "id\0null", "id\nline"])(
    "keeps the session id %j inside the sessions directory",
    (session) => {
      const file = sessionFile("claude", session);
      expect(dirname(file)).toBe(sessionsDir());
      expect(file).toMatch(/\/claude-[\w.-]+\.jsonl$/);
    },
  );
});

describe("read", () => {
  // Hooks run in parallel and can be killed mid-append, so a ledger can hold a half-written line.
  it("skips a line that is not JSON and keeps the ones around it", () => {
    const file = sessionFile("claude", "torn");
    const verdict = (decision: string): Entry => ({
      ts: 1,
      type: "verdict",
      phase: "stop",
      decision,
    });
    append(file, verdict("block"));
    writeFileSync(file, '{"ts":2,"type":"verd', { flag: "a" });
    writeFileSync(file, "\n", { flag: "a" });
    append(file, verdict("allow"));
    expect(read(file).map((e) => e.type === "verdict" && e.decision)).toEqual(["block", "allow"]);
    expect(summarize(read(file)).factsSinceBlock).toBe(0);
  });
});

describe("acknowledged", () => {
  const ev = (
    fact: Entry extends infer E ? (E extends { type: "event"; fact: infer F } ? F : never) : never,
  ): Entry => ({
    ts: 1,
    type: "event",
    phase: "stop",
    hookEvent: "x",
    tool: "x",
    fact,
  });
  const edit = ev({ kind: "edit", files: ["a.ts"], deleted: [], code: ["a.ts"] });
  const stop = ev({ kind: "stop", stopHookActive: false, messageHash: "h" });
  const block: Entry = { ts: 1, type: "verdict", phase: "stop", decision: "block" };
  const ls = ev({
    kind: "command",
    command: "ls",
    exitCode: 0,
    verify: false,
    fingerprint: "f",
    summary: "",
    code: [],
  });

  it("blocks the first stop after an unverified edit", () =>
    expect(decideStop(summarize([edit, stop]), false, undefined, {}).kind).toBe("block"));

  it("names the project's check instead of repeating every pattern", () => {
    const config = { verify: ["\\bpnpm test\\b", "\\btsc\\b"] };
    const named = decideStop(summarize([edit, stop]), false, undefined, config, "pnpm test");
    const bare = decideStop(summarize([edit, stop]), false, undefined, config);
    expect(named.kind === "block" && named.message).toContain("Run `pnpm test`");
    expect(named.kind === "block" && named.message).not.toContain("Commands that count");
    expect(bare.kind === "block" && bare.message).toContain("Commands that count");
  });

  // The agent answered the block; read-only commands on later turns must not raise it again.
  it("allows later stops once a block was answered without new edits", () =>
    expect(
      decideStop(summarize([edit, stop, block, stop, ls, stop]), false, undefined, {}).kind,
    ).toBe("allow"));

  it("does not count a stop that came after other commands as an answer", () =>
    expect(decideStop(summarize([edit, stop, block, ls, stop]), false, undefined, {}).kind).toBe(
      "block",
    ));

  it("blocks again after a failing check, even once answered", () => {
    const failing = ev({
      kind: "command",
      command: "pnpm test",
      exitCode: 1,
      verify: true,
      fingerprint: "t",
      summary: "",
      code: [],
    });
    expect(
      decideStop(summarize([edit, stop, block, stop, failing, stop]), false, undefined, {}).kind,
    ).toBe("block");
  });

  it("blocks again after a new code edit", () =>
    expect(
      decideStop(summarize([edit, stop, block, stop, edit, stop]), false, undefined, {}).kind,
    ).toBe("block"));

  it("keeps blocking in strict mode", () =>
    expect(
      decideStop(summarize([edit, stop, block, stop, ls, stop]), false, undefined, { strict: true })
        .kind,
    ).toBe("block"));
});
