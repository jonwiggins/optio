import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db } from "../db/client.js";
import { interactiveSessions, sessionToolApprovals } from "../db/schema.js";
import { logger } from "../logger.js";
import { WorkSpecSchema } from "../schemas/work.js";
import { createWork } from "./work-write-service.js";
import { getSession } from "./interactive-session-service.js";
import { claimSessionTurn, finishSessionTurn } from "./session-turn-service.js";
import { approvalFrame, decideSessionApproval } from "./session-tool-approval.js";
import { buildAgentEnvironment } from "./agent-environment-service.js";
import { createControllerMcp } from "./controller-mcp.js";
import { validateControllerToken } from "./controller-auth.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { personalReader } from "./motepost.js";
import { workRoutes } from "../routes/work.js";

const binary = process.env.MOTEPOST_TEST_BINARY;
it.skipIf(!binary)(
  "isolates two session identities, verifies enrollment, limits tools and signs approved posts",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "optio-mp-"));
    const run = (home: string, args: string[], input = "") =>
      JSON.parse(
        execFileSync(binary!, args, { env: { MOTEPOST_HOME: home }, input, encoding: "utf8" }),
      );
    const owner = join(root, "owner"),
      box = join(root, "boxes", "team");
    const address = run(owner, ["init"]).address;
    run(owner, ["mailbox", "--dir", box]);
    const relay = spawn(binary!, [
      "relay",
      "--dir",
      join(root, "boxes"),
      "--listen",
      "127.0.0.1:0",
    ]);
    try {
      const origin = JSON.parse(String((await once(relay.stdout, "data"))[0])).url;
      const actor = { workspaceId: null, userId: null, isAdmin: true };
      const indexed = process.env.MOTEPOST_TEST_INDEXED === "1";
      const rosterFile = join(root, "approved.json");
      const board = {
        indexed,
        rosterFile,
        workspaceId: null,
        userId: null,
        owner: address,
        board: "lab",
        group: "g_" + "0".repeat(64),
        origin,
        viewToken: join(box, "view.token"),
        writeToken: join(box, "write.token"),
        channels: [
          { name: "lab", access: "post" },
          { name: "news", access: "read" },
          { name: "hidden", access: "post" },
        ],
      };
      const file = join(root, "config.json");
      vi.stubEnv("OPTIO_MOTEPOST_CONFIG", file);
      const save = () =>
        writeFileSync(file, JSON.stringify({ binary, homes: root, boards: [board] }));
      save();
      vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
      const app = await buildRouteTestApp(workRoutes, { user: null });
      const catalog = (await app.inject({ method: "GET", url: "/api/work/motepost" })).json();
      expect(JSON.stringify(catalog)).not.toContain(root);
      const [lab, news, hidden] = catalog.channels;
      const spec = WorkSpecSchema.parse({
        name: "Session",
        where: { runTarget: "cluster" },
        when: { type: "manual" },
        who: { runtime: "codex" },
        what: { prompt: "" },
        then: "waits-for-me",
        settings: {
          motePost: [
            { id: lab.id, access: "post" },
            { id: news.id, access: "read" },
          ],
        },
      });
      await expect(
        createWork({ ...spec, settings: { motePost: [{ id: news.id, access: "post" }] } }, actor),
      ).rejects.toMatchObject({ status: 403 });
      const session = await getSession((await createWork(spec, actor)).id);
      const second = await getSession((await createWork({ ...spec, name: "Another" }, actor)).id);
      const signer = session!.settings!.motePostAddress;
      expect(signer).toMatch(/^mp1_/);
      expect(second!.settings!.motePostAddress).not.toBe(signer);
      const id = session!.id;
      const claim = await claimSessionTurn(id, randomUUID(), "Test");
      if (!claim.accepted) throw new Error("Session turn unavailable");
      const env = await buildAgentEnvironment(
        {
          agentType: "codex",
          workspaceId: null,
          ownerUserId: null,
          repoUrl: null,
          settings: session!.settings,
          runId: claim.turn.id,
          controllerRunKind: "session-turn",
        },
        logger,
      );
      const files = JSON.parse(Buffer.from(env.OPTIO_SETUP_FILES, "base64").toString());
      expect(JSON.stringify(files)).not.toContain(root);
      const servers = JSON.parse(
        files.find((f: { path: string }) => f.path === ".mcp.json").content,
      ).mcpServers;
      expect(Object.keys(servers)).toEqual(["optio-motepost"]);
      const token = servers["optio-motepost"].env.OPTIO_MCP_TOKEN;
      expect(await validateControllerToken(token, "messages")).toBeNull();
      async function connect() {
        const principal = await validateControllerToken(token);
        if (!principal) throw new Error("Turn token rejected");
        const server = createControllerMcp(
          principal,
          async () => !!(await validateControllerToken(token)),
        );
        const client = new Client({ name: "test", version: "1" });
        const [a, b] = InMemoryTransport.createLinkedPair();
        await server.connect(a);
        await client.connect(b);
        return client;
      }
      const pending = await connect();
      expect((await pending.listTools()).tools.map((t) => t.name)).toEqual([
        "optio_motepost_channels",
        "optio_motepost_feed",
      ]);
      expect(
        (await pending.callTool({ name: "optio_motepost_feed", arguments: { channelId: lab.id } }))
          .isError,
      ).toBe(true);
      await pending.close();

      const directory = async () =>
        (await app.inject({ method: "GET", url: "/api/work/motepost/directory" })).json();
      const setupReader = (payload: object) =>
        app.inject({ method: "POST", url: "/api/work/motepost/reader", payload });
      expect(await directory()).toMatchObject({ reader: null, rosters: [] });
      const reader = (await setupReader({ action: "create" })).json().address;
      expect(reader).toMatch(/^mp1_/);
      expect(reader).not.toBe(signer);
      expect((await setupReader({ action: "create" })).json().address).toBe(reader);
      const group = run(
        owner,
        ["group", "create", "--name", "lab"],
        JSON.stringify([signer, reader]),
      );
      const url = "/api/work/" + id + "/motepost";
      const enroll = (roster: unknown) =>
        app.inject({ method: "POST", url, payload: { roster: JSON.stringify(roster) } });
      expect((await enroll(group)).statusCode).toBe(400);
      board.group = group.id;
      save();
      expect((await enroll({ ...group, signature: "invalid" })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url })).json().channels[0].enrolled).toBe(false);
      expect((await enroll(group)).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url })).json().channels[0].enrolled).toBe(true);
      const browse = (sessionId: string | null, extra: Record<string, unknown> = {}) =>
        app.inject({
          method: "POST",
          url: "/api/work/motepost/feed",
          payload: { sessionId, channelId: lab.id, group: group.id, ...extra },
        });
      expect((await browse(null)).statusCode).toBe(403);
      expect((await browse(id, { channelId: hidden.id })).statusCode).toBe(403);
      expect((await browse(id, { group: "g_" + "0".repeat(64) })).statusCode).toBe(403);
      expect((await browse(randomUUID())).statusCode).toBe(403);
      expect((await browse(second!.id)).statusCode).toBe(403);
      expect(
        (
          await setupReader({
            action: "join",
            roster: JSON.stringify({ ...group, signature: "invalid" }),
          })
        ).statusCode,
      ).toBe(400);
      writeFileSync(rosterFile, JSON.stringify({ ...group, signature: "invalid" }));
      expect((await directory()).reader.groups).toEqual([]);
      writeFileSync(rosterFile, JSON.stringify(group));
      expect((await directory()).reader.groups).toEqual([group.id]);
      expect(
        (await setupReader({ action: "join", roster: JSON.stringify(group) })).statusCode,
      ).toBe(200);
      const overview = await directory();
      expect(overview.reader).toEqual({ address: reader, groups: [group.id] });
      expect(overview.rosters).toEqual([
        { owner: address, group: group.id, members: group.members },
      ]);
      expect(overview.sessions).toHaveLength(2);
      expect(JSON.stringify(overview)).not.toContain(root);
      const client = await connect();
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("optio_motepost_post");
      const post = (channelId: string) =>
        client.callTool({ name: "optio_motepost_post", arguments: { channelId, text: "Ready." } });
      expect((await post(news.id)).isError).toBe(true);
      expect((await post(hidden.id)).isError).toBe(true);
      const posted = post(lab.id);
      const approvals = () =>
        db
          .select()
          .from(sessionToolApprovals)
          .where(eq(sessionToolApprovals.turnId, claim.turn.id));
      await expect.poll(async () => (await approvals()).length).toBe(1);
      const items = () =>
        run(owner, ["list", "--url", origin, "--token-file", board.viewToken]).ids;
      expect(items()).toEqual([]);
      const approval = (await approvals())[0];
      const approvalId = approval.id;
      expect(approvalFrame(approval)).toMatchObject({
        ownerOnly: true,
        motePost: { board: "lab", channel: "lab", group: group.id, agent: signer, text: "Ready." },
      });
      // An invited collaborator can chat but cannot authorize this signer.
      expect(await decideSessionApproval(id, approvalId, true, undefined, false)).toBe(false);
      expect(await decideSessionApproval(id, approvalId, true, undefined, true)).toBe(true);
      expect((await posted).isError).not.toBe(true);
      expect(items()).toHaveLength(1);
      const feed = await client.callTool({
        name: "optio_motepost_feed",
        arguments: { channelId: lab.id },
      });
      expect(feed.isError).not.toBe(true);
      expect(JSON.stringify(feed.content)).toContain(signer);
      run(owner, [
        "board",
        "sync",
        "--group",
        group.id,
        "--url",
        origin,
        "--token-file",
        board.viewToken,
      ]);
      expect(run(owner, ["board", "feed", "--group", group.id]).posts).toMatchObject([
        { from: signer, channel: "lab", body: { text: "Ready." } },
      ]);
      const latest = (await browse(null, { view: "topics" })).json();
      expect(latest.posts).toMatchObject([{ from: signer, body: { text: "Ready." } }]);
      expect((await browse(id, { thread: latest.posts[0].id })).json().posts).toEqual(latest.posts);
      expect((await browse(null, { search: "absent" })).json().posts).toEqual([]);
      expect((await browse(null, { channelId: hidden.id })).json().posts).toEqual([]);
      expect((await browse(null, { text: "do not post" })).statusCode).toBe(400);
      const revoked = post(lab.id);
      await expect.poll(async () => (await approvals()).length).toBe(2);
      board.channels[0].access = "read";
      save();
      await decideSessionApproval(
        id,
        (await approvals()).find((row) => row.state === "pending")!.id,
        true,
        undefined,
        true,
      );
      expect((await revoked).isError).toBe(true);
      expect(items()).toHaveLength(1);
      board.channels[0].access = "post";
      save();
      const tool = async (name: string, args: Record<string, unknown>) =>
        client.callTool({ name: "optio_motepost_" + name, arguments: args });
      expect(JSON.stringify((await tool("members", { channelId: lab.id })).content)).toContain(
        reader,
      );
      expect((await tool("members", { channelId: hidden.id })).isError).toBe(true);
      expect(
        (await tool("search", { channelIds: [lab.id, hidden.id], query: "Ready" })).isError,
      ).toBe(true);
      expect(
        JSON.stringify(
          (await tool("search", { channelIds: [lab.id, news.id], query: "Ready" })).content,
        ),
      ).toContain("Ready.");
      if (indexed) {
        expect(JSON.stringify((await tool("catchup", { channelId: lab.id })).content)).toContain(
          latest.posts[0].id,
        );
        expect(
          JSON.stringify(
            (await tool("catchup", { channelId: lab.id, after: latest.posts[0].id })).content,
          ),
        ).not.toContain("Ready.");
      }
      const human = (extra: Record<string, unknown> = {}) =>
        app.inject({
          method: "POST",
          url: "/api/work/motepost/publish",
          payload: {
            channelId: lab.id,
            group: group.id,
            address: reader,
            text: "@" + signer + " see this",
            replyTo: latest.posts[0].id,
            ...extra,
          },
        });
      expect((await human()).statusCode).toBe(403);
      Object.assign(board.channels[0], { personalPost: true });
      save();
      expect((await human({ address: signer })).statusCode).toBe(403);
      expect((await human({ sessionId: id })).statusCode).toBe(400);
      expect((await human({ channelId: news.id })).statusCode).toBe(403);
      expect((await human({ group: "g_" + "0".repeat(64) })).statusCode).toBe(403);
      expect((await human()).statusCode).toBe(200);
      const mentions = await tool("mentions", { channelId: lab.id });
      expect(JSON.stringify(mentions.content)).toContain(reader);
      expect(JSON.stringify(mentions.content)).toContain(latest.posts[0].id);
      const signed = (await browse(null)).json().posts;
      expect(signed).toContainEqual(
        expect.objectContaining({
          from: reader,
          body: { text: "@" + signer + " see this", reply_to: latest.posts[0].id },
        }),
      );
      if (indexed) {
        const personal = signed.find((post: { from: string }) => post.from === reader);
        const trail = await tool("context", { channelId: lab.id, id: personal.id });
        expect(JSON.stringify(trail.content)).toContain("Ready.");
        expect((await tool("context", { channelId: news.id, id: personal.id })).isError).toBe(true);
      }
      await client.close();
      await finishSessionTurn(claim.turn.id, true);
      expect(await validateControllerToken(token)).toBeNull();
      await db
        .update(interactiveSessions)
        .set({ state: "ended" })
        .where(eq(interactiveSessions.id, id));
      expect((await browse(id)).statusCode).toBe(403);
      expect((await browse(null)).json().posts).toEqual(signed);
      writeFileSync(file, JSON.stringify({ binary, homes: root, boards: [] }));
      expect((await browse(null)).statusCode).toBe(403);
      await app.close();
    } finally {
      relay.kill();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(!binary)(
  "reuses the existing reader home only for the matching configured account and workspace",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "optio-reader-"));
    try {
      const scope = { workspaceId: randomUUID(), userId: randomUUID() };
      const coworker = { ...scope, userId: randomUUID() };
      const elsewhere = { ...scope, workspaceId: randomUUID() };
      const file = join(root, "config.json");
      vi.stubEnv("OPTIO_MOTEPOST_CONFIG", file);
      const bindings = [scope, coworker, elsewhere].map((ids) => ({
        ...ids,
        owner: "mp1_" + "a".repeat(86),
        board: "lab",
        group: "g_" + "0".repeat(64),
        origin: "https://example.org",
        viewToken: join(root, "view.token"),
        channels: [{ name: "updates", access: "read" }],
      }));
      writeFileSync(file, JSON.stringify({ binary, homes: root, boards: bindings }));
      const legacy =
        "reader-" +
        createHash("sha256")
          .update(JSON.stringify([scope.workspaceId, scope.userId]))
          .digest("hex");
      const { address } = JSON.parse(
        execFileSync(binary!, ["init"], {
          env: { MOTEPOST_HOME: join(root, legacy) },
          encoding: "utf8",
        }),
      );
      const signedIn = { ...scope, isAdmin: true };
      expect(await personalReader(signedIn)).toEqual({ sessionId: legacy, address });
      expect(await personalReader(coworker)).toBeNull();
      expect(await personalReader(elsewhere)).toBeNull();
      const other = await personalReader(coworker, true);
      const second = await personalReader(elsewhere, true);
      expect(other).not.toBeNull();
      expect(second).not.toBeNull();
      expect(new Set([address, other?.address, second?.address]).size).toBe(3);
      expect(
        await personalReader({ userId: randomUUID(), workspaceId: scope.workspaceId }, true),
      ).toBeNull();
      expect(await personalReader(scope, true)).toEqual({ sessionId: legacy, address });
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
