import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPooledAgentCommand } from "../services/pooled-agent-command.js";
import { buildPooledStartScript } from "./pod-env.js";

const require = createRequire(import.meta.url);
const env = {
  OPTIO_PAIRED_CODEX: JSON.stringify({
    accessToken: "test-secret-sentinel",
    chatgptAccountId: "test-account",
    expiresAt: Date.now() + 3600000,
  }),
  OPTIO_PROMPT: "--literal-prompt",
  OPTIO_CODEX_MODEL: "gpt-6.3-astra",
  OPTIO_CODEX_EFFORT: "high",
};
const command = buildPooledAgentCommand("codex", env, { maxTurns: 25, label: "session" });

describe("paired Codex runner", () => {
  it("only hands the secret over a pipe after setup", () => {
    const script = buildPooledStartScript({
      runId: "test",
      workDir: "/workspace/test",
      agentCommand: command,
      env,
    });
    const pipe = script.split("\n").filter((line) => line.includes("test-secret-sentinel"));
    expect(pipe).toHaveLength(1);
    expect(pipe[0]).toMatch(/^exec 8< /);
    expect(script.indexOf(pipe[0])).toBeGreaterThan(script.indexOf("OPTIO_WORK_SETUP_COMMANDS"));
    expect(command.join("\n")).not.toContain("test-secret-sentinel");
    expect(() =>
      buildPooledAgentCommand(
        "codex",
        { ...env, OPENAI_API_KEY: "configured" },
        { maxTurns: 25, label: "job" },
      ),
    ).toThrow(/Conflicting/);
  });

  it.each(["success", "denied", "refresh"])(
    "runs against an isolated stand-in app server (%s)",
    (scenario) => {
      const dir = mkdtempSync(join(tmpdir(), "paired-codex-"));
      try {
        const ws = createRequire(require.resolve("@fastify/websocket")).resolve("ws");
        writeFileSync(
          join(dir, "codex"),
          `#!/usr/bin/env node
const {WebSocketServer}=require(${JSON.stringify(ws)});
const assert=require("node:assert/strict");
const args=process.argv.slice(2);
assert(!JSON.stringify([args,process.env]).includes("test-secret-sentinel"));
assert.equal(process.env.CODEX_HOME,process.env.OPTIO_RUN_DIR+"/codex");
assert(!process.env.OPENAI_API_KEY && !process.env.CODEX_API_KEY);
if(args[0]==="app-server"){
  const path=args[args.indexOf("--listen")+1].slice("unix://".length);
  const server=require("node:http").createServer();
  const wss=new WebSocketServer({server});
  wss.on("connection",socket=>socket.on("message",data=>{
    const msg=JSON.parse(data.toString());
    if(msg.method==="initialize")socket.send(JSON.stringify({id:1,result:{}}));
    if(msg.method==="account/login/start"){
      assert.deepEqual(msg.params,{type:"chatgptAuthTokens",accessToken:"test-secret-sentinel",chatgptAccountId:"test-account"});
      socket.send(JSON.stringify(${JSON.stringify(scenario)}==="denied"?{id:2,error:{message:msg.params.accessToken}}:
        ${JSON.stringify(scenario)}==="refresh"?{method:"account/chatgptAuthTokens/refresh",id:3}:{id:2,result:{type:"chatgptAuthTokens"}}));
    }
  }));
  server.listen(path);
}else{
  assert.equal(args[0],"exec");
  assert.equal(args[1],"--remote");
  assert.match(args[2],/^unix:/);
  assert.deepEqual(args.slice(3),["-m","gpt-6.3-astra","-c",'model_reasoning_effort="high"',"--json","--","--literal-prompt"]);
  console.log("thread.started");
}
`,
          { mode: 0o700 },
        );
        const result = spawnSync(
          "bash",
          [
            "-c",
            ['exec 8< <(printf "%s" "$MOCK_LOGIN")', "unset MOCK_LOGIN", ...command].join("\n"),
          ],
          {
            cwd: dir,
            encoding: "utf8",
            timeout: 6000,
            env: {
              PATH: dir + ":" + process.env.PATH,
              HOME: dir,
              OPTIO_RUN_DIR: join(dir, "run"),
              MOCK_LOGIN: env.OPTIO_PAIRED_CODEX,
              OPTIO_PROMPT: env.OPTIO_PROMPT,
            },
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(scenario === "success" ? 0 : 1);
        expect(result.stdout.includes("thread.started")).toBe(scenario === "success");
        expect(result.stdout + result.stderr).not.toContain("test-secret-sentinel");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
