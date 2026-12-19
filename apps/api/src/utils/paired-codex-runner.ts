/**
 * Injected into the agent, so existing images with Codex 0.177 work.
 * Use the app-server external login API and the normal exec JSON stream.
 * `codex login --with-access-token` expects an agent identity, not a
 * ChatGPT token. No login file or refresh token is needed.
 *
 * https://developers.openai.com/codex/app-server/
 * https://developers.openai.com/codex/cli/reference/
 */
export const pairedCodexRunner = String.raw`
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const dir = mkdtempSync("/tmp/optio-codex-");
const sock = dir + "/server.sock";
const remote = "unix://" + sock;
let server, client, ws, proxy, done = false;
const timeout = setTimeout(() => finish(1), 30000);
function finish(code) {
  if (done) return;
  done = true;
  clearTimeout(timeout);
  if (code !== 0) console.error("[optio] Paired Codex failed. Check the machine login and agent image, then retry.");
  ws?.close();
  proxy?.close();
  client?.kill();
  server?.kill();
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
    const args = ["exec", "--remote", remote, ...process.argv.slice(1), "--json", "--", prompt];
    const observer = "/opt/optio/subagent-observer.mjs";
    client = existsSync(observer)
      ? spawn(process.execPath, [observer,"codex",...args], {stdio:["ignore","inherit","inherit"]})
      : spawn("codex", args, {stdio:["ignore","inherit","inherit"]});
    client.on("exit", code => finish(code ?? 1));
  }
};
`;
