import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { db } from "../db/client.js";
import { users, workspaceMembers } from "../db/schema.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import { listenWsApp, WsTestClient } from "../test-utils/integration/ws-client.js";
import authPlugin from "../plugins/auth.js";
import { authRoutes } from "../routes/auth.js";
import { controllerMcpRoutes } from "../routes/controller-mcp.js";
import { conversationExposed, expose } from "../services/board-exposure.js";
import { createApiKey } from "../services/api-key-service.js";
import { createSession, revokeSession } from "../services/session-service.js";
import { issueControllerToken, validateControllerToken } from "../services/controller-auth.js";
import { sendControllerSessionMessage } from "../services/controller-sessions.js";
import { listSessionChatEvents } from "../services/interactive-session-service.js";
import { claimQueuedSessionTurn, finishSessionTurn } from "../services/session-turn-service.js";
import { resetVersionCache } from "../services/version-service.js";
import { optioChatWs } from "./optio-chat.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetVersionCache();
});

async function fixture(local = false) {
  vi.stubEnv("OPTIO_AUTH_DISABLED", String(local));
  vi.stubEnv("OPTIO_UPDATE_CHECK", "false");
  const workspaceId = local ? null : (await insertWorkspace()).id;
  const profile = {
    externalId: randomUUID(),
    email: randomUUID() + "@example.invalid",
    displayName: "Admin",
  };
  const { token: login, user } = await createSession("github", profile);
  if (workspaceId) {
    await db
      .update(users)
      .set({ deploymentAdmin: true, defaultWorkspaceId: workspaceId })
      .where(eq(users.id, user.id));
    await db.insert(workspaceMembers).values({ userId: user.id, workspaceId, role: "admin" });
  }
  const pat = (await createApiKey(user.id, "preview")).token;
  const { app, wsBase } = await listenWsApp([
    async (app) => {
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);
      // The browser-like WS test client cannot set a cookie.
      app.addHook("onRequest", async (req) => {
        if (req.url === "/ws/optio/chat?cookie") req.headers.cookie = `optio_session=${login}`;
      });
      await app.register(authPlugin);
      await authRoutes(app);
      await optioChatWs(app);
      await controllerMcpRoutes(app);
    },
  ]);
  const sockets: WsTestClient[] = [];
  let claimed: string | undefined;
  async function open(mode: "pat" | "pat-upgrade" | "login-upgrade" | "cookie" | "local") {
    let token = mode === "pat" ? pat : undefined;
    if (mode.endsWith("-upgrade")) {
      const r = await app.inject({
        url: "/api/auth/ws-token",
        headers: { authorization: "Bearer " + (mode === "pat-upgrade" ? pat : login) },
      });
      expect(r.statusCode).toBe(200);
      token = r.json().token;
    }
    const client = new WsTestClient(
      wsBase + "/ws/optio/chat" + (mode === "cookie" ? "?cookie" : ""),
      { token },
    );
    sockets.push(client);
    const history = await client.next((f) => f.type === "history");
    return { client, history };
  }
  async function claim(sessionId: string) {
    const turn = await claimQueuedSessionTurn(sessionId);
    if (!turn) throw new Error("No queued message");
    claimed = turn.id;
    return issueControllerToken({
      kind: "session-turn",
      id: turn.id,
      ownerUserId: local ? null : user.id,
      workspaceId,
      access: "manage",
    });
  }
  async function finish() {
    if (claimed) await finishSessionTurn(claimed, true);
    claimed = undefined;
  }
  async function plan(token: string) {
    const result = await app.inject({
      method: "POST",
      url: "/api/mcp",
      headers: {
        authorization: "Bearer " + token,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "optio_plan_instance_update", arguments: {} },
      },
    });
    expect(result.statusCode).toBe(200);
    return result.json();
  }
  return {
    open,
    login,
    user,
    claim,
    finish,
    plan,
    async close() {
      await finish();
      await Promise.all(sockets.map((c) => c.close()));
      await app.close();
    },
  };
}

async function send(client: WsTestClient, requestId = randomUUID()) {
  client.send({
    type: "message",
    requestId,
    content: "Check for updates",
    localPreview: true,
    loginSessionId: randomUUID(),
  });
  await client.next(
    (f) =>
      f.type === "queue" &&
      f.messages.some((m: { requestId: string }) => m.requestId === requestId),
  );
  return requestId;
}

it.each(["pat", "pat-upgrade"] as const)(
  "keeps %s chat separate from authorized previews in the same conversation",
  async (mode) => {
    const f = await fixture();
    try {
      const {
        client,
        history: { sessionId },
      } = await f.open(mode === "pat" ? "cookie" : "login-upgrade");
      const pat = await f.open(mode);
      expect(pat.history.sessionId).toBe(sessionId);
      await send(client);
      const authorized = await f.claim(sessionId);
      const requestId = await send(pat.client);
      // Retrying that same request from the signed-in tab cannot promote it.
      await send(client, requestId);
      const response = await f.plan(authorized);
      expect(response.result.isError).not.toBe(true);
      expect(JSON.stringify(response)).not.toContain("blockers");
      const card = await client.next((frame) => !!frame.instanceUpdate);
      expect(card.instanceUpdate).toMatchObject({ status: "disabled", canApply: false });
      expect((await f.open("cookie")).history.frames).toContainEqual(card);
      expect((await f.open(mode)).history.frames).toEqual([]);
      expect(await listSessionChatEvents(sessionId)).toEqual([]);
      await f.finish();
      const queued = await f.claim(sessionId);
      const principal = await validateControllerToken(queued);
      expect(principal?.sessionPolicy?.instancePreview).toBe(false);
      const refused = await f.plan(queued);
      expect(refused.error || refused.result?.isError).toBeTruthy();
      await db.update(users).set({ deploymentAdmin: false }).where(eq(users.id, f.user.id));
      expect((await f.open("cookie")).history.frames).toEqual([]);
      expect(pat.client.frames.some((frame) => frame.instanceUpdate)).toBe(false);
      expect(await listSessionChatEvents(sessionId, { includeInstanceUpdates: true })).toHaveLength(
        1,
      );
    } finally {
      await f.close();
    }
  },
);

it("rechecks the login during discovery and before executing queued messages", async () => {
  const f = await fixture();
  try {
    const {
      client,
      history: { sessionId },
    } = await f.open("login-upgrade");
    await send(client);
    const token = await f.claim(sessionId);
    await send(client);
    vi.stubEnv("OPTIO_UPDATE_CHECK", "true");
    vi.stubEnv("OPTIO_INSTANCE_ID", undefined);
    vi.stubEnv("OPTIO_VERSION", "0.27.0");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await revokeSession(f.login);
        return Response.json({
          draft: false,
          prerelease: false,
          tag_name: "v0.28.0",
          published_at: "2026-12-10T00:00:00Z",
        });
      }),
    );
    expect((await f.plan(token)).result.isError).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(await listSessionChatEvents(sessionId, { includeInstanceUpdates: true })).toEqual([]);
    await f.finish();
    expect(
      (await validateControllerToken(await f.claim(sessionId)))?.sessionPolicy?.instancePreview,
    ).toBe(false);
  } finally {
    await f.close();
  }
});

it("still asks after Clear in a conversation that read the message board", async () => {
  const f = await fixture(true);
  try {
    const {
      client,
      history: { sessionId },
    } = await f.open("local");
    await expose([sessionId]);
    // Its pod and files outlive the messages.
    client.send({ type: "interrupt" });
    await client.next((frame) => frame.type === "history");
    expect(await conversationExposed(sessionId)).toBe(true);
  } finally {
    await f.close();
  }
});

it.each([true, false])(
  "requires a panel message, including with sign-in disabled (%s)",
  async (local) => {
    const f = await fixture(local);
    try {
      const {
        client,
        history: { sessionId },
      } = await f.open(local ? "local" : "cookie");
      await send(client);
      const principal = await validateControllerToken(await f.claim(sessionId));
      expect(principal?.sessionPolicy?.instancePreview).toBe(true);
      await sendControllerSessionMessage(
        { ...principal!, run: { kind: "session-turn", id: randomUUID(), sessionId: randomUUID() } },
        sessionId,
        "Check for updates",
      );
      await f.finish();
      expect(
        (await validateControllerToken(await f.claim(sessionId)))?.sessionPolicy?.instancePreview,
      ).toBe(false);
    } finally {
      await f.close();
    }
  },
);
