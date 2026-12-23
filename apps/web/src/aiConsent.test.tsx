import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AiConsentDialog } from "./components/AiConsent";
import { apiRequest } from "./lib/api";

const json = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => window.localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

it.each([
  ["Yes, use AI", "yes"],
  ["No, keep AI off", "no"],
])("asks once, remembers '%s', and repeats the request with that answer", async (button, choice) => {
  const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) =>
    (init.headers as Record<string, string>)["X-AI-Consent"] ? json(200, { ok: true }) : json(403, { code: "ai_consent", message: "choose" }));
  vi.stubGlobal("fetch", fetchMock);
  render(<AiConsentDialog />);
  const both = Promise.all([apiRequest("/care-chat/a", { method: "POST" }), apiRequest("/care-chat/b", { method: "POST" })]);
  fireEvent.click(await screen.findByRole("button", { name: button }));
  await both;
  expect(window.localStorage.getItem("carecircle_ai_consent")).toBe(choice);
  await waitFor(() => expect(screen.queryByRole("button", { name: button })).toBeNull());
  await apiRequest("/care-chat/c", { method: "POST" });
  expect(fetchMock).toHaveBeenCalledTimes(5);
});
