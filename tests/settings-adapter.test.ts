import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

// @ts-expect-error The adapter is plain JavaScript that the Herdr settings host runs.
import { adapter } from "../src/settings-adapter.mjs";
import { loadSessionSurgeryConfig } from "../src/config.ts";

const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** The host's JsonStore without the lock: what the adapter relies on is read, update with a revision, unknown keys kept. */
class TestStore {
  constructor(private readonly file: string) {}
  async read(): Promise<{ object: Record<string, unknown>; revision: string }> {
    let text = "";
    try { text = await readFile(this.file, "utf8"); } catch { return { object: {}, revision: hash("") }; }
    return { object: JSON.parse(text), revision: hash(text) };
  }
  async update(expected: string | undefined, mutate: (object: Record<string, unknown>) => void): Promise<{ revision: string }> {
    const current = await this.read();
    if (expected !== undefined && expected !== current.revision) throw new TestError("STALE_REVISION", "stale");
    const next = structuredClone(current.object);
    mutate(next);
    const text = `${JSON.stringify(next, null, 2)}\n`;
    await mkdir(join(this.file, ".."), { recursive: true });
    await writeFile(`${this.file}.tmp`, text);
    await rename(`${this.file}.tmp`, this.file);
    return { revision: hash(text) };
  }
}

class TestError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) { super(message); }
}

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function rig() {
  const root = await mkdtemp(join(tmpdir(), "pi-session-surgery-settings-"));
  directories.push(root);
  const agentDir = join(root, "agent");
  const projectRoot = join(root, "project");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(join(projectRoot, ".pi"), { recursive: true });
  const ctx = { agentDir, projectRoot, projectTrusted: true, home: root, JsonStore: TestStore, SettingsError: TestError };
  return { agentDir, projectRoot, ctx, globalFile: join(agentDir, "extensions", "session-surgery.json"), projectFile: join(projectRoot, ".pi", "session-surgery.json") };
}

describe("Session Surgery settings adapter", () => {
  test("is declared in package.json and ships in the package", () => {
    expect(packageJson.herdrSettings).toEqual({ contract: 1, adapter: "./src/settings-adapter.mjs" });
    expect(packageJson.files).toContain("src");
  });

  test("publishes the one option the extension reads, with the default config.ts resolves", async () => {
    const { ctx, agentDir, projectRoot } = await rig();
    const schema = adapter.schema(ctx);
    const rows = schema.sections.flatMap((section: { rows: unknown[] }) => section.rows) as Array<{ id: string; default: unknown; scopes: string[] }>;
    expect(rows.map((row) => row.id)).toEqual(["autoAfterCompaction"]);
    expect(rows[0]?.scopes).toEqual(["global", "project"]);
    expect(rows[0]?.default).toBe(loadSessionSurgeryConfig(projectRoot, agentDir, true).autoAfterCompaction);
  });

  test("global value: a write is what config.ts then reads, and a reset removes it", async () => {
    const { ctx, agentDir, projectRoot, globalFile } = await rig();
    await writeFile(globalFile, JSON.stringify({ keep: { me: 1 } }));
    let read = await adapter.read(ctx, "global");
    expect(read.values.autoAfterCompaction).toEqual({ value: true, origin: "default", overridden: false });
    const set = await adapter.set(ctx, { rowId: "autoAfterCompaction", scope: "global", value: false, expectedRevision: read.revision });
    expect(JSON.parse(await readFile(globalFile, "utf8"))).toEqual({ keep: { me: 1 }, autoAfterCompaction: false });
    expect(loadSessionSurgeryConfig(projectRoot, agentDir, false).autoAfterCompaction).toBe(false);
    read = await adapter.read(ctx, "global");
    expect(read.revision).toBe(set.revision);
    expect(read.values.autoAfterCompaction).toEqual({ value: false, origin: "global", overridden: true });
    await adapter.reset(ctx, { rowId: "autoAfterCompaction", scope: "global", expectedRevision: read.revision });
    expect(JSON.parse(await readFile(globalFile, "utf8"))).toEqual({ keep: { me: 1 } });
    expect(loadSessionSurgeryConfig(projectRoot, agentDir, false).autoAfterCompaction).toBe(true);
  });

  test("project value wins over the global one, as config.ts resolves it, and inherits when absent", async () => {
    const { ctx, agentDir, projectRoot, globalFile, projectFile } = await rig();
    await writeFile(globalFile, JSON.stringify({ autoAfterCompaction: false }));
    let project = await adapter.read(ctx, "project");
    expect(project.values.autoAfterCompaction).toEqual({ value: false, origin: "global", overridden: false });
    await adapter.set(ctx, { rowId: "autoAfterCompaction", scope: "project", value: true, expectedRevision: project.revision });
    expect(loadSessionSurgeryConfig(projectRoot, agentDir, true).autoAfterCompaction).toBe(true);
    project = await adapter.read(ctx, "project");
    expect(project.values.autoAfterCompaction).toEqual({ value: true, origin: "project", overridden: true });
    await adapter.reset(ctx, { rowId: "autoAfterCompaction", scope: "project", expectedRevision: project.revision });
    expect(JSON.parse(await readFile(projectFile, "utf8"))).toEqual({});
    expect(loadSessionSurgeryConfig(projectRoot, agentDir, true).autoAfterCompaction).toBe(false);
  });

  test("refuses a wrong type and an unreadable file instead of guessing or overwriting", async () => {
    const { ctx, globalFile } = await rig();
    const read = await adapter.read(ctx, "global");
    await expect(adapter.set(ctx, { rowId: "autoAfterCompaction", scope: "global", value: "yes", expectedRevision: read.revision })).rejects.toMatchObject({ code: "INVALID_VALUE" });
    await writeFile(globalFile, '{"autoAfterCompaction":"yes"}\n');
    await expect(adapter.read(ctx, "global")).rejects.toMatchObject({ code: "STORE_INVALID" });
    await expect(adapter.set(ctx, { rowId: "autoAfterCompaction", scope: "global", value: true, expectedRevision: hash('{"autoAfterCompaction":"yes"}\n') })).rejects.toMatchObject({ code: "STORE_INVALID" });
    expect(await readFile(globalFile, "utf8")).toBe('{"autoAfterCompaction":"yes"}\n');
  });

  test("a stale revision is refused and writes nothing", async () => {
    const { ctx, globalFile } = await rig();
    const read = await adapter.read(ctx, "global");
    await writeFile(globalFile, '{"autoAfterCompaction":false}\n');
    await expect(adapter.set(ctx, { rowId: "autoAfterCompaction", scope: "global", value: true, expectedRevision: read.revision })).rejects.toMatchObject({ code: "STALE_REVISION" });
    expect(await readFile(globalFile, "utf8")).toBe('{"autoAfterCompaction":false}\n');
  });
});
