import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const save = vi.fn();
const google = {
  provider: "google",
  displayName: "Google",
  configurable: true,
  enabled: true,
  source: "database",
  clientId: "id",
  hasClientSecret: true,
  allowedDomains: [] as string[],
  allowedEmails: [] as string[],
  callbackUrl: "http://localhost/callback",
  updatedAt: null,
};
vi.mock("@/lib/api-client", () => ({
  api: {
    getSignInConfig: async () => ({
      bootstrap: false,
      canEdit: true,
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
  render(<SignInSetupForm mode="settings" />);
  expect(await accounts()).toBeChecked();
  expect(screen.getByDisplayValue("a@gmail.com, b@acme.com")).toBeInTheDocument();
});
