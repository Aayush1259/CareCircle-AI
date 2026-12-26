import { beforeEach, expect, it, vi } from "vitest";
import type { UserRecord } from "@carecircle/shared";

/** A small stand-in for the database that writes down each call. It is not the real Supabase. */
const { calls, answers, fake } = vi.hoisted(() => {
  const calls: string[] = [];
  const answers: Record<string, { data?: unknown; error?: { message: string; status?: number } }> = {};
  const reply = (key: string) => {
    calls.push(key);
    return { data: answers[key]?.data ?? null, error: answers[key]?.error ?? null };
  };
  const from = (table: string) => {
    let action = "select";
    const query: Record<string, unknown> = {
      then: (done: (value: unknown) => unknown) => Promise.resolve(reply(`${action} ${table}`)).then(done),
    };
    for (const name of ["select", "eq", "in"]) query[name] = () => query;
    for (const name of ["delete", "update"]) query[name] = () => ((action = name), query);
    return query;
  };
  const fake = {
    from,
    storage: { from: () => ({ list: async () => reply("list pictures"), remove: async (paths: string[]) => reply(`remove ${paths.join(",")}`) }) },
    auth: { admin: { deleteUser: async () => reply("delete sign-in") } },
  };
  return { calls, answers, fake };
});
vi.mock("./services/supabase", () => ({ supabaseAdmin: fake, supabasePublic: null }));

import { persistenceService } from "./services/persistence";

const viewer = { id: "user_1", authUserId: "0b0f7a52-6c1e-4b52-9d43-0a4f0e1c2d3e", email: "a@b.co", name: "Ana" } as UserRecord;
const blank = { name: "Deleted account", email: "deleted-user_1@deleted.invalid" };
const run = () => persistenceService.deleteAccount(viewer, ["p1"], blank);

beforeEach(() => {
  calls.length = 0;
  for (const key of Object.keys(answers)) delete answers[key];
});

it("removes files first, then records, and the sign-in and profile last", async () => {
  answers["select documents"] = { data: [{ storage_path: "documents/p1/scan.pdf" }] };
  answers["list pictures"] = { data: [{ name: "me.png" }] };
  await run();
  expect(calls).toContain("remove documents/p1/scan.pdf,uploads/user_1/me.png");
  expect(calls.findIndex((call) => call.startsWith("remove"))).toBeLessThan(calls.indexOf("delete patients"));
  expect(calls.slice(-2)).toEqual(["delete sign-in", "update users"]);
  expect(calls).not.toContain("delete users");
});

it("stops before the sign-in when a step fails, so the person can try again", async () => {
  answers["delete patients"] = { error: { message: "offline" } };
  await expect(run()).rejects.toThrow("patients");
  expect(calls).not.toContain("delete sign-in");
  expect(calls).not.toContain("update users");
});

it("finishes when the sign-in was already deleted by an earlier try", async () => {
  answers["delete sign-in"] = { error: { message: "not found", status: 404 } };
  await run();
  expect(calls.at(-1)).toBe("update users");
});

it("keeps the family's shared messages and deletes private chats", async () => {
  answers["select chat_sessions"] = { data: [{ id: "family_p2", patient_id: "p2" }] };
  await run();
  expect(calls).not.toContain("delete chat_sessions");
  answers["select chat_sessions"] = { data: [{ id: "family_p2", patient_id: "p2" }, { id: "chat_1", patient_id: "p2" }] };
  await run();
  expect(calls).toContain("delete chat_sessions");
});
