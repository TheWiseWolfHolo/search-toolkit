#!/usr/bin/env node
import { redact } from "./provenance.js";
import { parseServerArgs } from "./server-args.js";
import { PACKAGE_VERSION } from "./version.js";

let parsed: ReturnType<typeof parseServerArgs>;
try {
  parsed = parseServerArgs(process.argv.slice(2));
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : String(error)));
  process.exit(2);
}

if (parsed.version) {
  console.log(PACKAGE_VERSION);
  process.exit(0);
}
if (parsed.help) {
  console.log(`search-toolkit-mcp ${PACKAGE_VERSION}\n\nUsage: search-toolkit-mcp [--config <path>] [--profile full|curated|lean] [-v|--version] [-h|--help]`);
  process.exit(0);
}

try {
  const [{ StdioServerTransport }, { createProtocolServer }, { SearchToolkit }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/stdio.js"),
    import("./server-factory.js"),
    import("./toolkit.js"),
  ]);
  const toolkit = new SearchToolkit(parsed.configPath, parsed.profile ? { profile: parsed.profile } : {});
  await toolkit.initialize();
  for (const warning of toolkit.warnings) {
    console.error(`Search Toolkit warning: ${redact(warning)}`);
  }

  let inFlight = 0;
  let drainRequested = false;
  let shuttingDown = false;
  let drainTimer: NodeJS.Timeout | undefined;
  let shutdownPromise: Promise<void> | undefined;

  const flushAndExit = (code: number): void => {
    if (process.stdout.writableNeedDrain) {
      process.stdout.once("drain", () => process.exit(code));
    } else {
      process.exit(code);
    }
  };

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
    shutdownPromise = (async () => {
      await server.close().catch(() => undefined);
      await toolkit.close().catch(() => undefined);
    })();
    return shutdownPromise;
  };

  const maybeFinishDrain = (): void => {
    if (!drainRequested || shuttingDown || inFlight > 0) return;
    // Yield one tick so any JSON-RPC response queued by Protocol._onrequest (or frame arriving before EOF)
    // is written to stdout before server.close() tears down the stdio transport.
    setImmediate(() => {
      if (drainRequested && !shuttingDown && inFlight === 0) {
        void shutdown().finally(() => flushAndExit(0));
      }
    });
  };

  const beginDrain = (graceMs: number): void => {
    if (drainRequested) return;
    drainRequested = true;
    drainTimer = setTimeout(() => {
      void shutdown().finally(() => flushAndExit(0));
    }, graceMs);
    drainTimer.unref();
    maybeFinishDrain();
  };

  const server = createProtocolServer(toolkit, {
    isOwner: true,
    principalScope: "local",
    onCallStart: () => {
      inFlight += 1;
    },
    onCallEnd: () => {
      inFlight = Math.max(0, inFlight - 1);
      maybeFinishDrain();
    },
  });

  const handleStdinEof = (): void => {
    // Safety ceiling so a wedged upstream cannot keep an orphaned stdio server alive forever.
    beginDrain(60_000);
  };

  const handleSignal = (): void => {
    if (drainRequested) {
      // Second signal forces immediate shutdown instead of waiting for the remaining grace period.
      void shutdown().finally(() => flushAndExit(0));
      return;
    }
    beginDrain(10_000);
  };

  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  process.stdin.once("end", handleStdinEof);
  process.stdin.once("close", handleStdinEof);

  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : String(error)));
  process.exit(1);
}
