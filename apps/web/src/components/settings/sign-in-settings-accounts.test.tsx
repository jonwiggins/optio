import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const save = vi.fn();
let canEdit = true;
const google = {
  provider: "google",
  displayName: "Google",
  configurable: true,
  enabled: true,
  source: "database",
  clientId: "id",
  hasClientSecret: true,
  allowedDomains: [] as string[],
  allowedEmails: [] as string[] | undefined,
  allowedEmailCount: 0,
  callbackUrl: "http://localhost/callback",
  updatedAt: null,
};
vi.mock("@/lib/api-client", () => ({
  api: {
    getSignInConfig: async () => ({
      bootstrap: false,
      canEdit,
      canClaim: false,
      publicUrl: "http://localhost",
      providers: [google],
    }),
    listDeploymentAdmins: async () => ({ admins: [] }),
    saveSignInProvider: (...args: unknown[]) => save(...args),
  },
}));
vi.mock("@/hooks/use-current-user", () => ({
  useCurrentUser: () => ({
    user: { id: "u1", email: "me@gmail.com", displayName: "Me" },
    userId: "u1",
    authDisabled: false,
    loaded: true,
  }),
}));

import { SignInSetupForm } from "./sign-in-settings";

beforeEach(() => {
  save.mockReset().mockResolvedValue({ provider: google, bootstrap: false });
});
afterEach(() => {
  cleanup();
  google.allowedEmails = [];
  google.allowedEmailCount = 0;
  canEdit = true;
});

const accounts = () => screen.findByRole("checkbox", { name: /These Google accounts/ });

it("warns that anyone may sign in, and limits it to the admin's own account in one tick", async () => {
  render(<SignInSetupForm mode="settings" />);
  const box = await accounts();
  expect(screen.getByText(/anyone with a Google account can create/)).toBeInTheDocument();
  fireEvent.click(box);
  expect(screen.queryByText(/anyone with a Google account can create/)).toBeNull();
  fireEvent.submit(box.closest("form")!);
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0][1]).toMatchObject({
    allowedDomains: [],
    allowedEmails: ["me@gmail.com"],
  });
});

it("shows the saved accounts", async () => {
  google.allowedEmails = ["a@gmail.com", "b@acme.com"];
  google.allowedEmailCount = 2;
  render(<SignInSetupForm mode="settings" />);
  expect(await accounts()).toBeChecked();
  expect(screen.getByDisplayValue("a@gmail.com, b@acme.com")).toBeInTheDocument();
  expect(screen.getByText("Only 2 named accounts")).toBeInTheDocument();
});

it("tells people who can't edit it that sign-in is limited, without the addresses", async () => {
  canEdit = false;
  google.allowedEmails = undefined;
  google.allowedEmailCount = 1;
  render(<SignInSetupForm mode="settings" />);
  expect(await screen.findByText("Only 1 named account")).toBeInTheDocument();
  expect(screen.queryByText("Anyone with a Google account")).toBeNull();
});

it("asks before saving a list that leaves out the admin's own account", async () => {
  const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<SignInSetupForm mode="settings" />);
  const box = await accounts();
  fireEvent.click(box);
  fireEvent.change(screen.getByDisplayValue("me@gmail.com"), {
    target: { value: "typo@gmail.com" },
  });
  fireEvent.submit(box.closest("form")!);
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("me@gmail.com"));
  expect(save).not.toHaveBeenCalled();
  ask.mockRestore();
});

it("keeps saved accounts it wasn't shown", async () => {
  google.allowedEmails = undefined;
  google.allowedEmailCount = 1;
  render(<SignInSetupForm mode="settings" />);
  fireEvent.submit((await accounts()).closest("form")!);
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0][1]).not.toHaveProperty("allowedEmails");
});
