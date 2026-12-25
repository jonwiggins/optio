import Fastify from "fastify";
import { expect, it } from "vitest";
import { installErrorHandler } from "./route-errors.js";

async function answer(set: number | null, error: Error) {
  const app = Fastify();
  installErrorHandler(app);
  app.get("/", async (_req, reply) => {
    if (set) reply.status(set);
    throw error;
  });
  const res = await app.inject("/");
  await app.close();
  return { status: res.statusCode, body: res.json(), headers: res.headers };
}
const withStatus = (statusCode: number, headers?: object) =>
  Object.assign(new Error("its own words"), { statusCode, ...(headers ? { headers } : {}) });

it.each([200, 201, 204, 302])(
  "answers a fault after a route had set %i as a fault, without its message",
  async (set) => {
    expect(await answer(set, new Error("its own words"))).toMatchObject({
      status: 500,
      body: {
        statusCode: 500,
        error: "Internal Server Error",
        message: "Internal Server Error",
      },
    });
  },
);

it("keeps a refusal's status after a route had set a success", async () => {
  expect(await answer(201, withStatus(403))).toMatchObject({
    status: 403,
    body: { statusCode: 403, error: "Forbidden", message: "its own words" },
  });
});

it("keeps the error status a route had set", async () => {
  expect((await answer(404, new Error("Not here"))).status).toBe(404);
  expect((await answer(503, new Error("its own words"))).body.message).toBe("Service Unavailable");
});

it("keeps a thrown error's headers, not a fault's message", async () => {
  const res = await answer(null, withStatus(503, { "Retry-After": "2" }));
  expect(res.headers["retry-after"]).toBe("2");
  expect(res).toMatchObject({ status: 503, body: { message: "Service Unavailable" } });
});
