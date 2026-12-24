import { shellQuote } from "@optio/shared";

/**
 * Injected into the agent, so existing images with Codex 0.177 work.
 * Use the app-server external login API and the normal exec JSON stream.
 * `codex login --with-access-token` expects an agent identity, not a
 * ChatGPT token. No login file or refresh token is needed.
 *
 * With `--terminal <program> [args]` the client is Optio's PTY supervisor
 * instead of `codex exec`. The interactive CLI it starts connects to the same
 * app-server (`OPTIO_CODEX_REMOTE`), so it never holds a login of its own.
 *
 * https://developers.openai.com/codex/app-server/
 * https://developers.openai.com/codex/cli/reference/
 */
const pairedCodexRunner = String.raw`
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const dir = mkdtempSync("/tmp/optio-codex-");
const sock = dir + "/server.sock";
const remote = "unix://" + sock;
const terminal = process.argv[1] === "--terminal" ? process.argv.slice(2) : undefined;
let server, client, ws, proxy, done = false;
const timeout = setTimeout(() => finish(1), 30000);
async function stop(child, ms) {
  // Wait after SIGKILL too: it lands a moment later, and a process that is
  // still there when this one exits outlives the run that lent it the login.
  for (const [signal, wait] of [["SIGTERM", ms], ["SIGKILL", 2000]]) {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    child.kill(signal);
    await Promise.race([once(child, "exit"), delay(wait)]);
  }
}
async function finish(code) {
  if (done) return;
  done = true;
  clearTimeout(timeout);
  if (code !== 0) console.error("[optio] Paired Codex failed. Check the machine login and agent image, then retry.");
  ws?.close();
  proxy?.close();
  // The supervisor has to stop its tmux server, which is outside this
  // process group, and report the end of the turn. Don't outrun it.
  await stop(client, terminal ? 20000 : 2000);
  // On TERM the app-server first drains its turn. One waiting for a new
  // token never ends, and it would keep this one.
  await stop(server, 2000);
  rmSync(dir,{force:true,recursive:true});
  process.exit(code);
}
process.on("SIGTERM", () => finish(143));
process.on("SIGINT", () => finish(130));
process.on("uncaughtException", () => finish(1));
process.on("unhandledRejection", () => finish(1));

// Node's WebSocket cannot dial a Unix socket directly. Forward one local
// upgrade, gated by an unguessable path, and close the listener immediately.
// Both WebSocket framing and the upgrade handshake stay with the libraries.
async function controlSocket() {
  const nonce = "/" + randomUUID();
  proxy = createServer();
  proxy.on("upgrade", (req, socket, head) => {
    if (req.url !== nonce || req.headers.origin || !proxy.listening) return socket.destroy();
    proxy.close();
    const upstream = connect(sock);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    upstream.write("GET / HTTP/1.1\r\n" + Object.entries(req.headers)
      .map(([key,value]) => key + ": " + value).join("\r\n") + "\r\n\r\n");
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  return new WebSocket("ws://127.0.0.1:" + proxy.address().port + nonce);
}

const login = JSON.parse(readFileSync(8, "utf8"));
closeSync(8);
if (login.expiresAt <= Date.now() || !login.accessToken || !login.chatgptAccountId) finish(1);
const prompt = process.env.OPTIO_PROMPT;
delete process.env.OPTIO_PROMPT;
delete process.env.CODEX_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.CODEX_ACCESS_TOKEN;
// Optio's isolated container provides the sandbox for unattended work.
server = spawn("codex", ["app-server", "--listen", remote,
  "-c", 'approval_policy="never"', "-c", 'sandbox_mode="danger-full-access"'],
  {stdio:"ignore"});
server.on("exit", () => finish(1));
while (!existsSync(sock)) await delay(50);
ws = await controlSocket();
const send = msg => ws.send(JSON.stringify(msg));
ws.onclose = ws.onerror = () => finish(1);
ws.onopen = () => send({id:1, method:"initialize",params:{
  clientInfo:{name:"optio",version:"1"},capabilities:{experimentalApi:true}
}});
ws.onmessage = ({data}) => {
  const msg = JSON.parse(data);
  if (msg.method) {
    // Never replay a rejected token or fall back to another account.
    // A retry asks the paired daemon for a fresh login.
    if (msg.method === "account/chatgptAuthTokens/refresh") finish(1);
    return;
  }
  if (msg.error) finish(1);
  if (msg.id === 1 && msg.result) {
    send({method:"initialized"});
    send({id:2,method:"account/login/start",params:{type:"chatgptAuthTokens",
      accessToken:login.accessToken,chatgptAccountId:login.chatgptAccountId}});
    delete login.accessToken;
  } else if (msg.id === 2 && msg.result?.type === "chatgptAuthTokens" && !client) {
    clearTimeout(timeout);
    if (terminal) {
      client = spawn(process.execPath, terminal, {stdio:["ignore","inherit","inherit"],
        env:{...process.env, OPTIO_PROMPT:prompt, OPTIO_CODEX_REMOTE:remote}});
      client.on("exit", code => finish(code ?? 1));
      return;
    }
    const args = ["exec", "--remote", remote, ...process.argv.slice(1), "--json", "--", prompt];
    const observer = "/opt/optio/subagent-observer.mjs";
    client = existsSync(observer)
      ? spawn(process.execPath, [observer,"codex",...args], {stdio:["ignore","inherit","inherit"]})
      : spawn("codex", args, {stdio:["ignore","inherit","inherit"]});
    client.on("exit", code => finish(code ?? 1));
  }
};
`;

const START = `exec node --input-type=module -e ${shellQuote(pairedCodexRunner)} --`;

/** The command that takes the login off descriptor 8 and runs Codex with it.
 * `args` are shell words: `codex exec` flags, or `--terminal` and its program. */
export function pairedCodexCommand(env: Record<string, string>, args: string): string {
  if (
    env.OPTIO_CODEX_AUTH_MODE ||
    env.OPTIO_CODEX_PROVIDER_CONFIG ||
    env.OPENAI_API_KEY ||
    env.CODEX_API_KEY
  )
    throw new Error("Conflicting Codex credentials");
  return `${START}${args} </dev/null`;
}

/** Whether a command reads the login. One that does not must never get it. */
export function readsPairedLogin(command: readonly string[]): boolean {
  return command.some((line) => line.startsWith(START));
}
