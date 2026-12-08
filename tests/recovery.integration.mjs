import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PiIntegrationTest, assistantMessage, text, toolCall } from "pi-coding-agent-test";

const fixture = fileURLToPath(new URL("./fixtures/boundary-probe.ts", import.meta.url));
const artifacts = fileURLToPath(new URL("../.tmp/test-runs", import.meta.url));
const chunks = { kind: "fixed", size: Number.MAX_SAFE_INTEGER };
const call = (id, name, args) => assistantMessage([
  toolCall({ id, name, arguments: args, chunks }),
], { stopReason: "toolUse" });

for (const transport of ["tui", "rpc"]) {
  for (const [scenario, level, reason] of [
    ["padding", "info", "trimmed:"],
    ["invalid-json", "error", "invalid JSONL at line 2"],
    ["broken-config", "error", "autoAfterCompaction must be true or false"],
    ["unsupported", "warning", "cannot point the live session"],
  ]) {
    test(`${transport} automatic surgery: ${scenario}`, async (t) => {
      const cwd = await mkdtemp(join(tmpdir(), "pi-surgery-recovery-"));
      t.after(() => rm(cwd, { recursive: true, force: true }));
      const agentDir = join(cwd, "agent");
      await mkdir(join(agentDir, "extensions"), { recursive: true });
      await writeFile(join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
      if (scenario === "broken-config") {
        await writeFile(join(agentDir, "extensions/session-surgery.json"), '{"autoAfterCompaction": "invalid"}');
      }
      await writeFile(join(cwd, "history.txt"), "Synthesized history that the checkpoint summarizes.\n".repeat(500));

      const result = await new PiIntegrationTest({
        testName: `recovery-${transport}-${scenario}`,
        cwd, artifactsDir: artifacts, extensions: [fixture], tools: ["read", "write"],
        ...(transport === "rpc" ? { transport } : { rawMode: false, tuiSize: { cols: 160, rows: 35 } }),
        isolateUserResources: false, piCommand: process.env.PI_SURGERY_TEST_PI ?? "pi",
        environment: {
          PI_CODING_AGENT_DIR: agentDir,
          PI_SURGERY_TEST_BOUNDARY: "turn_end",
          PI_SURGERY_TEST_COMPACTIONS: "1",
          PI_SURGERY_TEST_REFUSAL: scenario,
        },
        timeoutMs: 20000,
        conversation: [
          call("history", "read", { path: "history.txt" }),
          assistantMessage([text("Planning is finished.", { chunks })]),
          call("result", "write", { path: "result.txt", content: "done" }),
          assistantMessage([text("Implementation is finished.", { chunks })]),
        ],
      }).run("Read the fixture, then write the result.");

      const observations = (await readFile(join(cwd, "boundary-probe.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line));
      const before = observations.find(({ event }) => event === "before-trim");
      const after = observations.find(({ event }) => event === "after-trim");
      assert.ok(before && after, "Pi persisted a checkpoint and completed the post-compaction hook");
      assert.equal(after.contextUnchanged, true);
      assert.equal(after.reopenedContextUnchanged, true, "the on-disk context agrees after reopening");
      assert.equal(after.visibleHistoryUnchanged, true, "Pi reopens with the same visible history");
      assert.equal(after.sessionId, before.sessionId);
      assert.equal(after.leaf, before.leaf);
      assert.equal(after.file, before.file);
      const raw = await readFile(join(cwd, "boundary-session-final.jsonl"), "utf8");
      if (scenario === "padding") {
        assert.ok(after.size < before.size, `the file shrank: ${before.size} -> ${after.size}`);
        assert.equal(raw.includes("\0"), false);
        assert.equal(after.compactions, 1);
      } else {
        assert.equal(after.size, before.size, "the refused trim did not replace the file");
      }
      if (transport === "rpc") {
        const events = result.terminalOutput.trim().split("\n").map((line) => JSON.parse(line));
        const firstTurn = events.findIndex((event) => event.type === "turn_start");
        const notice = events.findIndex((event) => event.type === "extension_ui_request" &&
          event.method === "notify" && event.notifyType === level && event.message.includes(reason));
        assert.ok(firstTurn >= 0 && notice > firstTurn, "the native RPC notice arrived after the viewer could subscribe");
      } else {
        assert.ok(result.terminalOutput.replaceAll(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").includes(reason), `TUI did not show ${reason}`);
      }
      assert.equal(await readFile(join(cwd, "result.txt"), "utf8"), "done");
    });
  }
}
