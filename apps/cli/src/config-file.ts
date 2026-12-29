import { existsSync, lstatSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { CONFIG_FILENAME, LoomError, parseConfigText, resolveProjectPath, type LoomConfig } from "@ai-plugin-toolkit/core";

export interface LoadedConfig {
  rootDir: string;
  configPath: string;
  storageDir: string;
  config: LoomConfig;
}

/**
 * Project root for a command run without `--dir`: the nearest directory at or above
 * `start` that contains loom.config.json (like git finds .git). Falls back to `start`.
 */
export function findProjectRoot(start: string): string {
  let dir = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(dir, CONFIG_FILENAME))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(start);
    dir = parent;
  }
}

/** Read and validate `<rootDir>/loom.config.json`. */
export async function loadConfigFile(rootDir: string): Promise<LoadedConfig> {
  const root = path.resolve(rootDir);
  const configPath = path.join(root, CONFIG_FILENAME);
  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      throw new LoomError("CONFIG_NOT_FOUND", `No ${CONFIG_FILENAME} in ${root}. Run \`loom init\` first.`, {
        details: { configPath },
      });
    }
    throw cause;
  }
  const config = parseConfigText(text, configPath);
  return { rootDir: root, configPath, storageDir: resolveContainedPath(root, config.storage.dir, "storage.dir"), config };
}

/**
 * Real path of `target`, or of its nearest existing ancestor joined with the missing
 * remainder. A dangling symlink on the way is refused: writing through it would create
 * its target, wherever that is.
 */
function realpathOrAncestor(target: string, label: string): string {
  const missing: string[] = [];
  let probe = path.resolve(target);
  for (;;) {
    try {
      return path.join(realpathSync(probe), ...missing);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw cause;
      let isLink = false;
      try { isLink = lstatSync(probe).isSymbolicLink(); } catch { /* does not exist at all */ }
      if (isLink) throw new LoomError("INVALID_PATH", `${label} goes through a dangling symlink: ${probe}`);
      const parent = path.dirname(probe);
      if (parent === probe) return path.join(probe, ...missing);
      missing.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

/** `target` relative to `root`, both with symlinks resolved. */
function realRelative(root: string, target: string, label: string): string {
  return path.relative(realpathOrAncestor(root, "project directory"), realpathOrAncestor(target, label));
}

/** True when `target` (after resolving symlinks) is `root` itself or inside it. */
export function isInsideRealRoot(root: string, target: string, label: string): boolean {
  const relative = realRelative(root, target, label);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Resolve a configured project-relative path and refuse it if it escapes the project,
 * by text (`../x`) or through a symlink (`loom-docs -> ../outside`). The path may not
 * exist yet; its nearest existing ancestor is checked instead.
 */
export function resolveContainedPath(rootDir: string, relativePath: string, label: string): string {
  const resolved = resolveProjectPath(rootDir, relativePath, label);
  const relative = realRelative(rootDir, resolved, label);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new LoomError("INVALID_PATH", `${label} resolves outside the project directory through a symlink: ${relativePath}`);
  }
  return resolved;
}
