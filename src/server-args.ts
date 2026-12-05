import type { ToolkitProfile } from "./types.js";

export interface ParsedServerArgs {
  configPath?: string;
  profile?: ToolkitProfile;
  help: boolean;
  version: boolean;
}

export function parseServerArgs(argv: string[]): ParsedServerArgs {
  let configPath: string | undefined;
  let profile: string | undefined;
  let help = false;
  let version = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      version = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const takeValue = (): string => {
      if (eq >= 0) {
        const value = arg.slice(eq + 1);
        if (!value) throw new Error(`${name} requires a value`);
        return value;
      }
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) throw new Error(`${name} requires a value`);
      i += 1;
      return next;
    };
    if (name === "--config") {
      configPath = takeValue();
    } else if (name === "--profile") {
      profile = takeValue();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (profile !== undefined && profile !== "full" && profile !== "curated" && profile !== "lean") {
    throw new Error(`--profile must be "full", "curated", or "lean", got "${profile}"`);
  }
  return {
    ...(configPath ? { configPath } : {}),
    ...(profile ? { profile: profile as ToolkitProfile } : {}),
    help,
    version,
  };
}
