/** Dev-lab daemon for the iOS revamp: the real Local protocol, fictional long conversations.
 *  Only connects to a private fake-runtime dev lab (ports 4962–4979). Executes nothing. */
import { readFileSync, writeFileSync } from "node:fs";
const port = Number(process.argv[2] ?? 4972);
if (!Number.isInteger(port) || port < 4962 || port > 4979)
  throw new Error("Playback is only for a private dev-lab port");
const manifestPath = `/tmp/optio-showcase-${port}.json`;
const m = JSON.parse(readFileSync(manifestPath, "utf8"));
const api = async (path, data) => {
  const r = await fetch(
    `${m.api}${path}`,
    data
      ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(data),
        }
      : {},
  );
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
};
const { hosts } = await api("/api/local/hosts");
const host = hosts.find((h) => h.id === m.hostId);
if (host.hostname !== "optio-showcase.example") throw new Error("Wrong demo host");
const ws = new WebSocket(`${m.api.replace("http", "ws")}/ws/local/daemon`, [
  "optio-ws-v1",
  "optio-auth-demo",
]);
const send = (f) => ws.send(JSON.stringify(f));
const sessions = new Map();
let pong = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

ws.onmessage = async (ev) => {
  const f = JSON.parse(String(ev.data));
  if (f.type === "pong") pong = true;
  if (f.type === "spawn") send({ type: "started", terminalId: f.terminalId });
  if (f.type === "attach") {
    const s = sessions.get(f.terminalId);
    const text = s?.screen ?? "\x1b[2J\x1b[HExample shell\r\n$";
    send({
      type: "scrollback",
      terminalId: f.terminalId,
      attachId: f.attachId,
      dataB64: Buffer.from(text).toString("base64"),
    });
    send({ type: "size", terminalId: f.terminalId, cols: f.cols ?? 100, rows: f.rows ?? 32 });
  }
  if (f.type === "resize")
    send({ type: "size", terminalId: f.terminalId, cols: f.cols, rows: f.rows });
  if (f.type === "kill") send({ type: "exit", terminalId: f.terminalId, exitCode: 0 });
  if (f.type === "input") {
    const s = sessions.get(f.terminalId);
    if (!s || !s.agent) return;
    s.typed = (s.typed ?? "") + Buffer.from(f.dataB64, "base64").toString("utf8");
    if (!s.typed.includes("\r")) return;
    const text = s.typed.replace(/\r/g, "").trim();
    s.typed = "";
    if (!text) return;
    console.log(`[input] ${s.title}: ${text}`);
    const at = () => new Date().toISOString();
    const push = (entries) => send({ type: "transcript", terminalId: f.terminalId, entries });
    push([
      {
        seq: ++s.seq,
        role: "user",
        kind: "text",
        text,
        at: at(),
        detail: null,
        toolName: null,
        toolUseId: null,
        isError: false,
      },
    ]);
    send({
      type: "attention",
      terminalId: f.terminalId,
      state: "working",
      reason: "Example activity",
    });
    await sleep(1500);
    const id = `live-${s.seq}`;
    push([
      {
        seq: ++s.seq,
        role: "assistant",
        kind: "thinking",
        text: "Checking the files this touches before answering.",
        at: at(),
        detail: null,
        toolName: null,
        toolUseId: null,
        isError: false,
      },
      {
        seq: ++s.seq,
        role: "assistant",
        kind: "tool_use",
        text: 'rg -n "checkout" src',
        at: at(),
        detail: JSON.stringify({ command: 'rg -n "checkout" src' }),
        toolName: "Bash",
        toolUseId: id,
        isError: false,
      },
    ]);
    await sleep(1500);
    push([
      {
        seq: ++s.seq,
        role: "user",
        kind: "tool_result",
        text: "src/checkout/CheckoutDialog.tsx:14: export function CheckoutDialog()\nsrc/checkout/usePayment.ts:8: export function usePayment()",
        at: at(),
        detail: null,
        toolName: "Bash",
        toolUseId: id,
        isError: false,
      },
    ]);
    await sleep(2000);
    push([
      {
        seq: ++s.seq,
        role: "assistant",
        kind: "text",
        text: `Got it — “${text}”.\n\nI looked at the two files this touches and the change is small:\n\n1. \`CheckoutDialog.tsx\` keeps the focus trap.\n2. \`usePayment.ts\` is untouched.\n\nWant me to go ahead?`,
        at: at(),
        detail: null,
        toolName: null,
        toolUseId: null,
        isError: false,
      },
    ]);
    send({
      type: "attention",
      terminalId: f.terminalId,
      state: "needs_you",
      reason: "Example activity",
    });
  }
};
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
for (let n = 0; n < 20 && !pong; n++) {
  send({
    type: "hello",
    hostId: m.hostId,
    daemonVersion: "showcase-playback",
    dirs: host.dirs,
    terminals: [],
    claudeCredentials: false,
  });
  send({ type: "ping" });
  await sleep(200);
}
if (!pong) throw new Error("Demo daemon failed to connect");

// ── Fictional conversations ────────────────────────────────────────────────
const topics = [
  [
    "Make checkout easier to use from the keyboard. Preserve the payment flow.",
    "CheckoutDialog.tsx",
    "focus trapping",
  ],
  [
    "The Escape key should close the dialog and return focus to the button that opened it.",
    "useDialogFocus.ts",
    "focus return",
  ],
  ["Add tests for tab order through the address fields.", "CheckoutDialog.test.tsx", "tab order"],
  [
    "The postal code field loses its label on narrow screens — can you fix that?",
    "AddressFields.tsx",
    "field labels",
  ],
  ["Does the payment iframe still receive focus correctly?", "PaymentFrame.tsx", "iframe focus"],
  [
    "Run the whole checkout suite and tell me what fails.",
    "checkout.spec.ts",
    "the checkout suite",
  ],
  ["Summarize what changed so far as a table.", "CHANGELOG.md", "the summary"],
  [
    "Now make the error summary announce itself to screen readers.",
    "ErrorSummary.tsx",
    "live regions",
  ],
];
const longReply = (file, subject, n) =>
  [
    `## ${subject[0].toUpperCase()}${subject.slice(1)}`,
    "",
    `I worked through \`${file}\` and the code around it. Here is what I changed and why — turn ${n}.`,
    "",
    `- **Before:** ${subject} depended on the browser's default order, which skipped the summary link.`,
    "- **After:** the dialog owns an explicit order, and every control has a visible label.",
    "- **Unchanged:** validation, submission, and the payment provider's iframe.",
    "",
    "```tsx",
    "export function useDialogFocus(ref: RefObject<HTMLElement>) {",
    "  useEffect(() => {",
    "    const previous = document.activeElement as HTMLElement | null;",
    '    ref.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();',
    "    return () => previous?.focus();",
    "  }, [ref]);",
    "}",
    "```",
    "",
    "| Check | Result | Notes |",
    "| --- | --- | --- |",
    "| Tab order | Pass | Address → payment → summary |",
    "| Escape | Pass | Returns focus to the trigger |",
    "| Screen reader | Pass | Labels and the error summary are announced |",
    "",
    "The keyboard path now matches the pointer path step for step. I also ran the existing suite to make sure nothing else moved: 48 passed, 0 failed.",
    "",
    "Would you like me to open a draft PR, or keep going on the remaining fields?",
  ].join("\n");

function conversation(turns, seed = 0) {
  const entries = [];
  let seq = 0;
  let t = Date.now() - turns * 240000;
  const e = (role, kind, text, extra = {}) => {
    t += 4000;
    entries.push({
      seq: ++seq,
      role,
      kind,
      text,
      at: new Date(t).toISOString(),
      detail: null,
      toolName: null,
      toolUseId: null,
      isError: false,
      ...extra,
    });
  };
  for (let n = 0; n < turns; n++) {
    const [query, file, subject] = topics[(n + seed) % topics.length];
    e("user", "text", query, n === 0 ? { source: "prompt" } : {});
    e(
      "assistant",
      "thinking",
      `The request is about ${subject}. I should read ${file} first and check the tests that cover it.`,
    );
    const tools = 4 + ((n * 3 + seed) % 7);
    for (let k = 0; k < tools; k++) {
      const id = `tool-${n}-${k}`;
      const kind = k % 3;
      if (kind === 0) {
        e("assistant", "tool_use", `src/checkout/${file}`, {
          toolName: "Read",
          toolUseId: id,
          detail: JSON.stringify(
            { file_path: `/workspace/storefront/src/checkout/${file}` },
            null,
            2,
          ),
        });
        e(
          "user",
          "tool_result",
          Array.from(
            { length: 30 },
            (_, i) => `${String(i + 1).padStart(3)}  const line${i} = compute(${i}); // ${subject}`,
          ).join("\n"),
          { toolName: "Read", toolUseId: id },
        );
      } else if (kind === 1) {
        e("assistant", "tool_use", "pnpm vitest run src/checkout", {
          toolName: "Bash",
          toolUseId: id,
          detail: JSON.stringify({ command: "pnpm vitest run src/checkout" }, null, 2),
        });
        const fail = (n + k) % 9 === 0;
        e(
          "user",
          "tool_result",
          fail
            ? "FAIL src/checkout/CheckoutDialog.test.tsx > returns focus\nAssertionError: expected <button> to have focus"
            : " ✓ src/checkout/CheckoutDialog.test.tsx (12 tests) 412ms\n ✓ src/checkout/AddressFields.test.tsx (9 tests) 188ms\n\n Test Files  2 passed (2)\n      Tests  21 passed (21)",
          { toolName: "Bash", toolUseId: id, isError: fail },
        );
      } else {
        e("assistant", "text", `Updating ${file} so ${subject} is explicit rather than implied.`);
        e("assistant", "tool_use", `src/checkout/${file}`, {
          toolName: "Edit",
          toolUseId: id,
          detail: JSON.stringify(
            {
              file_path: `/workspace/storefront/src/checkout/${file}`,
              old_string: "tabIndex={-1}",
              new_string: "tabIndex={0}",
            },
            null,
            2,
          ),
        });
        e(
          "user",
          "tool_result",
          `The file /workspace/storefront/src/checkout/${file} has been updated.`,
          { toolName: "Edit", toolUseId: id },
        );
      }
    }
    e(
      "assistant",
      "text",
      n % 3 === 2
        ? `Done — ${subject} is covered now, and the suite is green.`
        : longReply(file, subject, n + 1),
    );
  }
  return entries;
}

const screenOf = (title, lines) =>
  "\x1b[2J\x1b[H" +
  [`\x1b[1m${title}\x1b[0m`, "Example session · simulated activity", "", ...lines]
    .map((l) => (l.startsWith("✓") ? `\x1b[32m✓\x1b[0m${l.slice(1)}` : l))
    .join("\r\n") +
  "\r\n";

const records = [
  {
    key: "claude",
    title: "Polish the checkout experience",
    agent: "claude-code",
    attention: "needs_you",
    turns: 40,
    seed: 0,
  },
  {
    key: "codex",
    title: "Build a faster product search",
    agent: "codex",
    attention: "working",
    turns: 6,
    seed: 3,
  },
  {
    key: "billing",
    title: "Migrate the billing webhooks to the new signer",
    agent: "claude-code",
    attention: "working",
    turns: 12,
    seed: 5,
  },
  {
    key: "flaky",
    title: "Fix the flaky cart total test",
    agent: "codex",
    attention: "needs_you",
    turns: 3,
    seed: 2,
  },
  {
    key: "notes",
    title: "Draft release notes for 4.2",
    agent: "claude-code",
    attention: "idle",
    turns: 2,
    seed: 6,
  },
  {
    key: "short",
    title: "Rename the promo banner flag",
    agent: "claude-code",
    attention: "needs_you",
    turns: 1,
    seed: 1,
  },
  { key: "terminal", title: "Storefront terminal", agent: null, attention: "idle", turns: 0 },
];
m.live = {};
for (const s of records) {
  const { terminal: t } = await api("/api/local/terminals", {
    hostId: m.hostId,
    dir: host.dirs[0].path,
    title: s.title,
    spec: s.agent
      ? {
          kind: "agent",
          agent: s.agent,
          mode: "interactive",
          prompt: topics[s.seed % topics.length][0],
        }
      : { kind: "shell" },
  });
  s.screen = screenOf(
    s.agent
      ? `${s.agent === "codex" ? "OpenAI Codex" : "Claude Code"}  ·  storefront`
      : "Storefront  ·  example workspace",
    [
      "› " + s.title,
      "",
      "✓ Read the component and its tests",
      "✓ Applied the change",
      "✓ Ran the suite",
      "",
      s.agent ? "Ready for your review." : "$",
    ],
  );
  sessions.set(t.id, s);
  m.live[s.key] = t.id;
  await sleep(250);
  send({ type: "attention", terminalId: t.id, state: s.attention, reason: "Example activity" });
  const entries = s.agent ? conversation(s.turns, s.seed) : [];
  s.seq = entries.length;
  send({
    type: "preview",
    terminalId: t.id,
    preview: entries.at(-1)?.text.split("\n")[0].replace("## ", "") ?? "Example shell ready",
    lastActivityAt: new Date().toISOString(),
  });
  for (let i = 0; i < entries.length; i += 100) {
    send({ type: "transcript", terminalId: t.id, entries: entries.slice(i, i + 100) });
    await sleep(60);
  }
  console.log(`${s.key}: ${t.id} (${entries.length} entries)`);
}
send({
  type: "agent-limits",
  limits: {
    codex: {
      primary: {
        usedPercent: 24,
        windowMinutes: 300,
        resetsAt: new Date(Date.now() + 10800000).toISOString(),
      },
      secondary: {
        usedPercent: 38,
        windowMinutes: 10080,
        resetsAt: new Date(Date.now() + 259200000).toISOString(),
      },
      planType: "pro",
      observedAt: new Date().toISOString(),
    },
  },
});
writeFileSync(manifestPath, JSON.stringify(m, null, 2) + "\n");
console.log("Lab playback ready. No commands or agents execute.");
const timer = setInterval(() => send({ type: "ping" }), 15000);
const close = () => {
  clearInterval(timer);
  setTimeout(() => {
    ws.close();
    process.exit(0);
  }, 250);
};
process.on("SIGTERM", close);
process.on("SIGINT", close);
