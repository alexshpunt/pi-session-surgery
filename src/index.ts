import { stat, unlink } from "node:fs/promises";

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildSessionContext, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";

import { loadSessionSurgeryConfig } from "./config.ts";

import type { ParsedSession } from "./session.ts";
import {
  activeBranch,
  buildCompactionCheckpoint,
  buildSlimSession,
  commitInPlace,
  readSessionPrefix,
  readStableSession,
  replacementSessionPath,
  serializeSession,
  SessionChangedError,
  SessionValidationError,
  writeReplacementSession,
} from "./session.ts";

const COMMAND = "session-surgery";

/** Pi throws this when a captured extension context died together with its session. */
const STALE_CONTEXT_PREFIX = "This extension ctx is stale after session replacement or reload.";

/** How a prepared replacement session ended up. */
type SwitchOutcome = "switched" | "cancelled" | "deferred";

/**
 * The live session manager, which also moves the current session file.
 *
 * `ExtensionContext.sessionManager` is typed read-only, but the object behind it is the running
 * `SessionManager`. Automatic surgery rewrites the file the session already uses and then tells the
 * manager to re-read it, which keeps the session, its identity and the transcript untouched.
 */
interface LiveSessionManager {
  setSessionFile?: (sessionFile: string) => void;
}

function liveSessionManager(ctx: ExtensionContext): LiveSessionManager {
  return ctx.sessionManager as unknown as LiveSessionManager;
}

/** Whether this Pi lets an extension point the live session at a rewritten file. */
function supportsInPlaceTrim(ctx: ExtensionContext): boolean {
  return typeof liveSessionManager(ctx).setSessionFile === "function";
}

/** Only persisted entries on the active branch can trigger automatic surgery. */
function latestCompactionId(ctx: ExtensionContext): string | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    if (branch[index].type === "compaction") return branch[index].id;
  }
  return undefined;
}

function isStaleContextError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(STALE_CONTEXT_PREFIX);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function previewText(sourceBytes: number, slimBytes: number, kept: number, removed: number): string {
  const saved = sourceBytes - slimBytes;
  const percent = sourceBytes === 0 ? 0 : (saved / sourceBytes) * 100;
  return [
    `Current session: ${formatBytes(sourceBytes)}`,
    `After surgery: ${formatBytes(slimBytes)}`,
    `Estimated removal: ${formatBytes(saved)} (${percent.toFixed(1)}%)`,
    `Entries kept: ${kept}; removed: ${removed}`,
    "Keeps user messages, assistant text/thinking, control records, and the newest compaction.",
    "Removes tool calls, tool results, bash records, and extension entries.",
  ].join("\n");
}

async function previewSession(ctx: ExtensionCommandContext): Promise<{ sourcePath: string; text: string }> {
  const sourcePath = ctx.sessionManager.getSessionFile();
  if (!sourcePath) throw new Error("The current session is not persisted to a file");
  const parsed = await readStableSession(sourcePath);
  const slim = buildSlimSession(parsed);
  const slimBytes = serializeSession(slim).byteLength;
  return {
    sourcePath,
    text: previewText(parsed.raw.byteLength, slimBytes, slim.keptCount, slim.originalCount - slim.keptCount),
  };
}

/** True while the source file still holds exactly the bytes the replacement was copied from. */
async function sourceUnchanged(sourcePath: string, snapshot: ParsedSession): Promise<boolean> {
  const current = await stat(sourcePath);
  return current.size === snapshot.sourceSize && current.mtimeMs === snapshot.sourceMtimeMs;
}

/** Remove a prepared replacement that never became the active session. */
async function removeReplacement(replacementPath: string): Promise<void> {
  try {
    await unlink(replacementPath);
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
}

/**
 * Switch to a prepared replacement session, but only while the switch cannot destroy work.
 *
 * Pi activates a session by aborting the active turn and dropping queued messages, and the
 * replacement was copied from an earlier snapshot. When anything arrived since that snapshot, or
 * work is queued, the replacement is removed and the caller retries at a quieter moment.
 */
async function switchToReplacement(
  ctx: ExtensionCommandContext,
  sourcePath: string,
  replacementPath: string,
  snapshot: ParsedSession,
  trimmedMessage: string,
): Promise<SwitchOutcome> {
  let replacementStarted = false;
  let reportAfterSwitch: ((message: string, level: "info" | "warning") => void) | undefined;
  let report: { message: string; level: "info" | "warning" } | undefined;
  try {
    if (
      ctx.hasPendingMessages() ||
      !ctx.isIdle() ||
      !(await sourceUnchanged(sourcePath, snapshot)) ||
      ctx.hasPendingMessages() ||
      !ctx.isIdle()
    ) {
      await removeReplacement(replacementPath);
      return "deferred";
    }

    const switched = await ctx.switchSession(replacementPath, {
      withSession: async (nextCtx) => {
        replacementStarted = true;
        // Pi prints its own "Resumed session" status after this callback returns, so the trim
        // report is delivered below instead of here; the replaced context stays valid for it.
        reportAfterSwitch = (message, level) => nextCtx.ui.notify(message, level);
        try {
          await unlink(sourcePath);
        } catch (error) {
          report = {
            message: `Session replaced, but the old file was not removed: ${String(error)}`,
            level: "warning",
          };
          return;
        }
        const replacementBytes = await stat(replacementPath).then(
          (stats) => stats.size,
          () => undefined,
        );
        report = {
          message:
            replacementBytes === undefined
              ? `${trimmedMessage}; the session file was replaced`
              : `${trimmedMessage}: ${formatBytes(snapshot.sourceSize)} → ${formatBytes(replacementBytes)}; the session file was replaced`,
          level: "info",
        };
      },
    });

    if (switched.cancelled && !replacementStarted) {
      await removeReplacement(replacementPath);
      return "cancelled";
    }
    if (report && reportAfterSwitch) reportAfterSwitch(report.message, report.level);
    return "switched";
  } catch (error) {
    // A switch that never started leaves the prepared file behind; a started one owns it now.
    if (!replacementStarted) await removeReplacement(replacementPath);
    throw error;
  }
}

/** Rewrite the session into a plain transcript after the user confirms the preview. */
async function runSurgery(ctx: ExtensionCommandContext): Promise<void> {
  await ctx.waitForIdle();
  const preview = await previewSession(ctx);
  if (!ctx.hasUI) throw new Error("Session surgery needs an interactive or RPC UI for confirmation");

  const confirmed = await ctx.ui.confirm(
    "Rewrite this session?",
    `${preview.text}\n\nThis creates a new session file and removes the old one after the switch. The removed tool history is gone for good.`,
  );
  if (!confirmed) {
    ctx.ui.notify("Session surgery cancelled", "info");
    return;
  }

  const parsed = await readStableSession(preview.sourcePath);
  const replacementPath = replacementSessionPath(preview.sourcePath);
  await writeReplacementSession(replacementPath, buildSlimSession(parsed));
  SessionManager.open(replacementPath).buildSessionContext();

  const outcome = await switchToReplacement(ctx, preview.sourcePath, replacementPath, parsed, "Session slimmed");
  if (outcome === "deferred") {
    ctx.ui.notify(
      "The session got busy or changed while the rewrite was prepared. Nothing was replaced; run /session-surgery again.",
      "warning",
    );
  }
  if (outcome === "cancelled") {
    ctx.ui.notify("Session switch cancelled. The prepared file was removed.", "warning");
  }
}

/**
 * Drop the invisible history of the active session right after a compaction.
 *
 * Everything before the compaction's first kept entry is invisible to the model, so it is dropped
 * with the older compaction records. The part the model can see is copied unchanged.
 *
 * The file is rewritten in place and the live manager re-reads it, so the session keeps its file,
 * its ID and its transcript. Nothing is aborted, which is what lets this run the moment Pi reports
 * the compaction instead of at some later quiet moment.
 */
async function trimAfterCompaction(
  compactionId: string,
  ctx: ExtensionContext,
  isCurrent: () => boolean,
  notify: ExtensionContext["ui"]["notify"],
): Promise<void> {
  const manager = ctx.sessionManager;
  const sourcePath = manager.getSessionFile();
  const sessionId = manager.getSessionId();
  if (!sourcePath) {
    notify("Compacted session not trimmed: this session is not saved to a file.", "warning");
    return;
  }
  const sameSession = () => isCurrent() && manager.getSessionFile() === sourcePath && manager.getSessionId() === sessionId;

  const snapshot = await readSessionPrefix(sourcePath);
  if (!sameSession()) return;
  if (manager.getLeafId() !== (snapshot.entries.at(-1)?.id ?? null)) throw new SessionChangedError(sourcePath);

  const branch = activeBranch(snapshot);
  const latest = [...branch].reverse().find((entry) => entry.type === "compaction");
  if (latest?.id !== compactionId) {
    if (branch[0]?.parentId && snapshot.entries.some((entry) => entry.id === compactionId)) {
      throw new SessionValidationError("active history cannot reach its compaction", "retained history has a missing parent");
    }
    notify("Compacted session not trimmed: that checkpoint is no longer the latest on the active branch.", "warning");
    return;
  }

  const replacementPath = replacementSessionPath(sourcePath);
  try {
    const replacement = await writeReplacementSession(replacementPath, buildCompactionCheckpoint(snapshot));
    if (!sameSession()) return;
    if (replacement.byteLength >= snapshot.sourceSize) {
      notify("Compacted session not trimmed: the rewrite would not save space.", "info");
      return;
    }
    const liveManager = liveSessionManager(ctx);
    if (!liveManager.setSessionFile) {
      notify("Compacted session not trimmed: this Pi cannot reload the rewritten session file.", "warning");
      return;
    }

    // No await between the final source/leaf/context checks, rename and live-manager reload.
    const leaf = manager.getLeafId();
    const context = buildSessionContext(manager.getEntries(), leaf);
    const carried = commitInPlace(sourcePath, replacementPath, snapshot, leaf, context);
    liveManager.setSessionFile(sourcePath);
    notify(
      `Compacted session trimmed: ${formatBytes(snapshot.sourceSize)} → ${formatBytes(replacement.byteLength + carried)}`,
      "info",
    );
  } finally {
    await removeReplacement(replacementPath);
  }
}

/** Register manual surgery and automatic post-compaction checkpointing. */
export default function register(pi: ExtensionAPI): void {
  let autoAfterCompaction = true;
  let generation = 0;
  const observedCompactions = new Set<string>();
  let requestedCompaction: { id: string; file: string | undefined; sessionId: string } | undefined;
  let pending: { id: string; ctx: ExtensionContext; generation: number; deferNotice: boolean } | undefined;
  let trimming: Promise<void> | undefined;
  let startupRefusal: Parameters<ExtensionContext["ui"]["notify"]> | undefined;
  const notices: Array<() => void> = [];

  const notifyFor = (ctx: ExtensionContext, inGeneration: number, defer: boolean): ExtensionContext["ui"]["notify"] =>
    (...args) => {
      const sessionId = ctx.sessionManager.getSessionId();
      const show = () => {
        if (generation === inGeneration && ctx.sessionManager.getSessionId() === sessionId) ctx.ui.notify(...args);
      };
      if (defer) notices.push(show);
      else show();
    };

  const flushNotices = (): void => {
    const ready = notices.splice(0);
    if (ready.length) setTimeout(() => { for (const show of ready) show(); }, 0);
  };

  pi.on("session_start", (_event, ctx) => {
    generation += 1;
    pending = undefined;
    observedCompactions.clear();
    requestedCompaction = undefined;
    startupRefusal = undefined;
    try {
      autoAfterCompaction = loadSessionSurgeryConfig(ctx.cwd, getAgentDir(), ctx.isProjectTrusted()).autoAfterCompaction;
    } catch (error) {
      autoAfterCompaction = false;
      const reason = error instanceof Error ? error.message : "cannot load the configuration";
      startupRefusal = [`Automatic session surgery disabled: ${reason}.`, "error"];
    }
    if (autoAfterCompaction && !supportsInPlaceTrim(ctx)) {
      autoAfterCompaction = false;
      startupRefusal = [
        "Automatic session surgery is off: this Pi cannot point the live session at a rewritten file.",
        "warning",
      ];
    }
    // Navigation to any existing branch must not look like a new compaction.
    if (autoAfterCompaction || startupRefusal) {
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type === "compaction") observedCompactions.add(entry.id);
      }
    }
  });

  /** Coalesce waiting requests, keeping each context tied to its session lifetime. */
  const runPendingTrim = async (): Promise<void> => {
    try {
      while (pending) {
        const request = pending;
        pending = undefined;
        const isCurrent = () => generation === request.generation && autoAfterCompaction;
        const notify = notifyFor(request.ctx, request.generation, request.deferNotice);
        try {
          await trimAfterCompaction(request.id, request.ctx, isCurrent, notify);
        } catch (error) {
          if (!isCurrent() || isStaleContextError(error)) continue;
          if (error instanceof SessionChangedError) {
            notify("Compacted session not trimmed: the session file changed while preparing the rewrite.", "warning");
            continue;
          }
          autoAfterCompaction = false;
          pending = undefined;
          const reason = error instanceof SessionValidationError ? error.reason : "the session file could not be read or rewritten";
          notify(`Automatic session surgery is off for this session: ${reason}.`, "error");
        }
      }
    } finally {
      // Release the worker in the same microtask as the final pending check.
      trimming = undefined;
    }
  };

  const requestTrim = async (id: string, ctx: ExtensionContext, deferNotice: boolean): Promise<void> => {
    if (!autoAfterCompaction) {
      // GUI RPC can start before its viewer subscribes. Explain the refusal when a checkpoint
      // actually needs trimming, once per loaded session, rather than at process startup.
      if (startupRefusal) {
        notifyFor(ctx, generation, deferNotice)(...startupRefusal);
        startupRefusal = undefined;
        flushNotices();
      }
      return;
    }
    observedCompactions.add(id);
    const file = ctx.sessionManager.getSessionFile();
    const sessionId = ctx.sessionManager.getSessionId();
    if (id !== requestedCompaction?.id || file !== requestedCompaction.file || sessionId !== requestedCompaction.sessionId) {
      requestedCompaction = { id, file, sessionId };
      pending = { id, ctx, generation, deferNotice };
      if (!trimming) trimming = runPendingTrim();
    }
    await trimming;
    flushNotices();
  };

  pi.on("session_compact", async (event, ctx) => {
    // Pi rebuilds its TUI chat after these handlers return.
    await requestTrim(event.compactionEntry.id, ctx, true);
  });

  const detectCompaction = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
    if (!autoAfterCompaction && !startupRefusal) return;
    const id = latestCompactionId(ctx);
    if (id && !observedCompactions.has(id)) await requestTrim(id, ctx, false);
  };

  // Boundary handlers return drafts. Pi persists them only after all handlers finish, so inspect
  // the branch at awaited post-boundary events, before a continuation or after the run settles.
  pi.on("turn_start", detectCompaction);
  pi.on("agent_settled", detectCompaction);

  pi.on("session_shutdown", () => {
    generation += 1;
    pending = undefined;
  });

  pi.registerCommand(COMMAND, {
    description: "Safely rewrite the current Pi session after showing a preview",
    handler: async (_args, ctx) => {
      try {
        await runSurgery(ctx);
      } catch (error) {
        ctx.ui.notify(`Session surgery failed: ${String(error)}`, "error");
      }
    },
  });
}
