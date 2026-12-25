import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentTerminalCommand } from "../services/agent-terminal-command.js";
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
const turn = "94bb5c4e-366e-4064-828b-9926cd75f5cb";
const execCommand = buildPooledAgentCommand("codex", env, { maxTurns: 25, label: "session" });

describe("paired Codex runner", () => {
  it("only hands the secret over a pipe after setup", () => {
    const script = buildPooledStartScript({
      runId: "test",
      workDir: "/workspace/test",
      agentCommand: execCommand,
      env,
    });
    const pipe = script.split("\n").filter((line) => line.includes("test-secret-sentinel"));
    expect(pipe).toHaveLength(1);
    expect(pipe[0]).toMatch(/^exec 8< /);
    expect(script.indexOf(pipe[0])).toBeGreaterThan(script.indexOf("OPTIO_WORK_SETUP_COMMANDS"));
    expect(execCommand.join("\n")).not.toContain("test-secret-sentinel");
    expect(() =>
      buildPooledAgentCommand(
        "codex",
        { ...env, OPENAI_API_KEY: "configured" },
        { maxTurns: 25, label: "job" },
      ),
    ).toThrow(/Conflicting/);
  });

  it("refuses to open the pipe for a command that would not read it", () => {
    const input = { runId: "test", workDir: "/workspace/test", env };
    const { OPTIO_PAIRED_CODEX: _, ...unpaired } = env;
    for (const agentCommand of [
      buildPooledAgentCommand("codex", unpaired, { maxTurns: 25, label: "session" }),
      agentTerminalCommand("codex", unpaired, turn, 25),
    ])
      expect(() => buildPooledStartScript({ ...input, agentCommand })).toThrow(/paired Codex/);
    const script = buildPooledStartScript({
      ...input,
      agentCommand: agentTerminalCommand("codex", env, turn, 25),
    });
    expect(script.match(/test-secret-sentinel/g)).toHaveLength(1);
  });

  // The refresh stand-in ignores TERM, like the real app-server while a turn waits for a token.
  it.each([
    ["exec", "success"],
    ["exec", "denied"],
    ["exec", "refresh"],
    ["terminal", "success"],
    ["terminal", "denied"],
    ["terminal", "refresh"],
    ["terminal", "expired"],
  ])("runs %s against an isolated stand-in app server (%s)", (mode, scenario) => {
    const terminal = mode === "terminal";
    const command = terminal ? agentTerminalCommand("codex", env, turn, 25) : execCommand;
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
  require("node:fs").writeFileSync("server.pid",String(process.pid));
  if(["refresh","expired"].includes(${JSON.stringify(scenario)}))process.on("SIGTERM",()=>{});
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
      if(${JSON.stringify(scenario)}==="expired")
        setTimeout(()=>socket.send(JSON.stringify({method:"account/chatgptAuthTokens/refresh",id:3})),1000);
    }
  }));
  server.listen(path);
}else if(${terminal}){
  const fs=require("node:fs");
  assert.match(args.join(" "),/--remote unix:\\S+ .*-m gpt-6.3-astra /);
  assert.deepEqual(args.slice(-2),["--","--literal-prompt"]);
  assert(fs.existsSync(args[args.indexOf("--remote")+1].slice("unix://".length)));
  assert(!fs.existsSync(process.env.CODEX_HOME+"/auth.json"));
  const sessions=process.env.CODEX_HOME+"/sessions/2026/12/24";
  fs.mkdirSync(sessions,{recursive:true});
  const event=(type,extra)=>({type:"event_msg",payload:{type,...extra}});
  const rows=[{type:"session_meta",payload:{id:${JSON.stringify(turn)}}},event("task_started",{turn_id:"t"})];
  if(${JSON.stringify(scenario)}==="success")rows.push(event("task_complete",{turn_id:"t",last_agent_message:"thread.started"}));
  fs.writeFileSync(sessions+"/rollout-test-${turn}.jsonl",rows.map(r=>JSON.stringify(r)+"\\n").join(""));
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
      // The terminal has a server until the supervisor stops it.
      writeFileSync(
        join(dir, "tmux"),
        `#!/bin/bash
case "$*" in
  *new-session*) touch alive; for a in "$@"; do case "$a" in *native.sh) "$a" ;; esac; done ;;
  *has-session*) [ -f alive ] ;;
  *kill-server*) sleep 1; rm alive; echo stopped >stopped ;;
esac
`,
        { mode: 0o700 },
      );
      const result = spawnSync(
        "bash",
        ["-c", ['exec 8< <(printf "%s" "$MOCK_LOGIN")', "unset MOCK_LOGIN", ...command].join("\n")],
        {
          cwd: dir,
          encoding: "utf8",
          timeout: 15_000,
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
      const server = Number(readFileSync(join(dir, "server.pid"), "utf8"));
      expect(() => process.kill(server, 0)).toThrow(/ESRCH/);
      if (terminal && ["success", "expired"].includes(scenario)) {
        expect(readFileSync(join(dir, "stopped"), "utf8")).toBe("stopped\n");
        expect(JSON.parse(result.stdout.trim().split("\n").at(-1)!).type).toBe(
          scenario === "success" ? "done" : "failed",
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
