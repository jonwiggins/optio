import { expect, it } from "vitest";
import { startFakeHttp } from "./fake-http.js";

it("keeps handler errors out of HTTP responses", async () => {
  const service = await startFakeHttp(
    () => {
      throw new Error("internal detail");
    },
    () => true,
  );
  try {
    const response = await fetch(service.url);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ message: "Fake HTTP handler failed" });
  } finally {
    await service.close();
  }
});
