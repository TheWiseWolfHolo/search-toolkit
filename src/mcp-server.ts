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

  let inFlight = 0;
  let stdinEnded = false;
  let shuttingDown = false;
  let drainTimer: NodeJS.Timeout | undefined;

  const flushAndExit = (code: number): void => {
    if (process.stdout.writableNeedDrain) {
      process.stdout.once("drain", () => process.exit(code));
    } else {
      process.exit(code);
    }
  };

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (drainTimer) clearTimeout(drainTimer);
    await server.close().catch(() => undefined);
    await toolkit.close().catch(() => undefined);
  };

  const maybeFinishAfterEof = (): void => {
    if (!stdinEnded || shuttingDown || inFlight > 0) return;
    // Yield one tick so any JSON-RPC frame just delivered before EOF can start executing.
    setImmediate(() => {
      if (stdinEnded && !shuttingDown && inFlight === 0) {
        void shutdown().finally(() => flushAndExit(0));
      }
    });
  };

  const server = createProtocolServer(toolkit, {
    isOwner: true,
    onCallStart: () => {
      inFlight += 1;
    },
    onCallEnd: () => {
      inFlight = Math.max(0, inFlight - 1);
      maybeFinishAfterEof();
    },
  });

  const handleStdinEof = (): void => {
    if (stdinEnded) return;
    stdinEnded = true;
    // Safety ceiling so a wedged upstream cannot keep an orphaned stdio server alive forever.
    drainTimer = setTimeout(() => {
      void shutdown().finally(() => flushAndExit(0));
    }, 60_000);
    drainTimer.unref();
    maybeFinishAfterEof();
  };

  process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
  process.stdin.once("end", handleStdinEof);
  process.stdin.once("close", handleStdinEof);

  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : String(error)));
  process.exit(1);
}
