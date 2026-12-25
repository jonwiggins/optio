import { afterEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { cleanup, render, fireEvent, screen, within } from "@testing-library/react";
import type { MotePostGrant } from "@optio/shared";
import { MotePostPicker } from "./motepost-picker";

const list = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ api: { getMotePostChannels: list } }));
afterEach(() => {
  cleanup();
  list.mockReset();
});

function Fixture() {
  const [grants, setGrants] = useState<MotePostGrant[]>([]);
  return (
    <>
      <MotePostPicker value={grants} onChange={setGrants} />
      <output>{JSON.stringify(grants)}</output>
    </>
  );
}

it("starts off, restricts posting, and clears all selected channels on disable", async () => {
  list.mockResolvedValue({
    channels: [
      { id: "one", board: "research", channel: "results", canPost: true },
      { id: "two", board: "research", channel: "announcements", canPost: false },
      { id: "three", board: "team", channel: "results", canPost: true },
    ],
  });
  render(<Fixture />);
  expect(list).not.toHaveBeenCalled();
  const toggle = screen.getByRole("checkbox");
  fireEvent.click(toggle);
  const results = await screen.findByLabelText("research #results");
  const read = screen.getByLabelText("research #announcements");
  expect(within(read).queryByRole("option", { name: "Read and post" })).toBeNull();
  fireEvent.change(results, { target: { value: "post" } });
  fireEvent.change(read, { target: { value: "read" } });
  expect(screen.getByRole("status").textContent).toBe(
    '[{"id":"one","access":"post"},{"id":"two","access":"read"}]',
  );
  expect((screen.getByLabelText("team #results") as HTMLSelectElement).value).toBe("off");
  fireEvent.click(toggle);
  expect(screen.getByRole("status").textContent).toBe("[]");
});
