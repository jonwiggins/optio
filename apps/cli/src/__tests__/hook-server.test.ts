import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { startHookServer, writeClaudeHookSettings } from "../local/hook-server.js";

it("accepts only the current terminal's token, including from the generated Claude hook", async () => {
  const token = randomBytes(32).toString("hex");
  const onHook = vi.fn();
  const dir = mkdtempSync(join(tmpdir(), "optio-hook-"));
  const server = await startHookServer((id) => (id === "t-1" ? token : undefined), onHook);
  try {
    const body = JSON.stringify({ hook_event_name: "Stop", session_id: "s-1" });
    const url = `http://127.0.0.1:${server.port}/hook/`;
    for (const [id, auth] of [
      ["t-1", ""],
      ["t-1", "Bearer " + randomBytes(32).toString("hex")],
      ["t-2", "Bearer " + token],
    ]) {
      const res = await fetch(url + id, {
        method: "POST",
        body,
        headers: auth ? { authorization: auth } : {},
      });
      expect(res.status).toBe(401);
    }
    expect(onHook).not.toHaveBeenCalled();

    const path = join(dir, "settings.json");
    writeClaudeHookSettings(path);
    const settings = readFileSync(path, "utf8");
    expect(settings).not.toContain(token);
    const command = JSON.parse(settings).hooks.Stop[0].hooks[0].command;
    const run = promisify(execFile)("/bin/sh", ["-c", command], {
      env: {
        PATH: process.env.PATH,
        OPTIO_LOCAL_DAEMON_PORT: String(server.port),
        OPTIO_LOCAL_TERMINAL_ID: "t-1",
        OPTIO_LOCAL_HOOK_TOKEN: token,
        http_proxy: "http://127.0.0.1:1",
      },
    });
    run.child.stdin!.end(body);
    await run;
    expect(onHook).toHaveBeenCalledExactlyOnceWith("t-1", "Stop", { sessionId: "s-1" });
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
