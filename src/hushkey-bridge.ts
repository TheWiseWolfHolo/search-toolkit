import { readFileSync } from "node:fs";
import { createConnection } from "node:net";

/**
 * Tiny one-shot bridge spawned ONCE per startup/reload via HushKey MCP `run_with_secrets`.
 * Reads ST_HK_0..ST_HK_<n-1> from its process environment, strips them immediately,
 * authenticates over a private one-time local IPC endpoint (Windows named pipe or
 * 0700-scoped POSIX Unix socket) with a 32-byte random proof, writes the values, and exits.
 */
async function serve(): Promise<void> {
  const rawLaunch = readFileSync(0, "utf8");
  const launch = JSON.parse(rawLaunch) as { endpoint?: unknown; proof?: unknown; count?: unknown };
  const endpoint = typeof launch.endpoint === "string" ? launch.endpoint : "";
  const proof = typeof launch.proof === "string" ? launch.proof : "";
  const count = typeof launch.count === "number" && Number.isInteger(launch.count) && launch.count >= 1 && launch.count <= 256
    ? launch.count
    : 0;
  if (!/^[0-9a-f]{64}$/.test(proof) || !count) throw new Error("Invalid bridge launch");
  const validEndpoint = process.platform === "win32"
    ? /^\\\\\.\\pipe\\search-toolkit-hk-[0-9a-f-]{36}$/.test(endpoint)
    : endpoint.endsWith("/ipc.sock") && endpoint.includes("st-hk-");
  if (!validEndpoint) throw new Error("Invalid bridge endpoint");

  const values: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const envName = `ST_HK_${i}`;
    const value = process.env[envName];
    delete process.env[envName];
    if (typeof value !== "string") throw new Error(`Missing injected secret slot ${i}`);
    values.push(value);
  }

  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(endpoint);
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error("Bridge IPC timed out"));
    });
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.end(`${proof}\n${JSON.stringify({ ok: true, values })}\n`, () => resolve());
    });
  });
}

serve().catch(() => {
  process.exitCode = 1;
});
