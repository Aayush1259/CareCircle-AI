import { demoAccounts } from "@carecircle/shared";
import { expect, it, vi } from "vitest";

const saved = vi.hoisted(() => [] as Array<{ table: string; row: Record<string, unknown> }>);

vi.mock("../env", async (original) => {
  const actual = await original<typeof import("../env")>();
  return { ...actual, featureFlags: { ...actual.featureFlags, supabaseEnabled: true } };
});

vi.mock("./supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => ({
      upsert: async (row: Record<string, unknown>) => {
        saved.push({ table, row });
        return { error: null };
      },
    }),
    auth: {
      admin: {
        listUsers: async () => ({ data: { users: [] }, error: null }),
        createUser: async ({ email }: { email: string }) => ({ data: { user: { id: `auth-${email}` } }, error: null }),
      },
    },
  },
}));

it("saves demo settings only for people who have an account", async () => {
  const { initializeSupabaseDemoSeed } = await import("./demoSeed");
  await initializeSupabaseDemoSeed();

  const settings = saved.filter(({ table }) => table === "app_settings").map(({ row }) => row.user_id);
  expect(settings.sort()).toEqual(demoAccounts.map((account) => account.id).sort());
});
