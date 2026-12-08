import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

/** User settings for automatic session checkpoint surgery. */
export interface SessionSurgeryConfig {
  autoAfterCompaction: boolean;
}

const DEFAULT_CONFIG: SessionSurgeryConfig = { autoAfterCompaction: true };

function readConfig(path: string, scope: "global" | "project"): Partial<SessionSurgeryConfig> {
  const name = `${scope} session-surgery.json`;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`cannot read ${name}`, { cause: error });
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${name} is not valid JSON`, { cause: error });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be a JSON object`);
  }

  const config = value as Record<string, unknown>;
  if (config.autoAfterCompaction !== undefined && typeof config.autoAfterCompaction !== "boolean") {
    throw new Error(`${name}: autoAfterCompaction must be true or false`);
  }
  return config as Partial<SessionSurgeryConfig>;
}

/** Load the global setting and an optional trusted-project override. */
export function loadSessionSurgeryConfig(
  cwd: string,
  agentDir: string,
  projectTrusted: boolean,
): SessionSurgeryConfig {
  const globalConfig = readConfig(join(agentDir, "extensions", "session-surgery.json"), "global");
  const projectConfig = projectTrusted
    ? readConfig(join(cwd, CONFIG_DIR_NAME, "session-surgery.json"), "project")
    : {};

  return { ...DEFAULT_CONFIG, ...globalConfig, ...projectConfig };
}
