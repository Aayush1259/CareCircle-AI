import { readFileSync } from "node:fs";
import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { buildPatientCapabilities, normalizePatientPermissions } from "@carecircle/shared";
import type { PatientAccessLevel, PatientAccessRecord, PatientAccessRole } from "@carecircle/shared";
import { env } from "./env";
import { createServer } from "./server";
import { resetLimits } from "./services/limits";
import { getState, resetState } from "./store";

/** Reads the routes from server.ts, so a new route is covered as soon as it is added. */
const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
const publicList = source.match(/publicApiPaths = new Set\(\[([\s\S]*?)\]/)?.[1] ?? "";
const publicPaths = new Set([...publicList.matchAll(/"([^"]+)"/g)].map((match) => match[1]));
publicPaths.add("/api/auth/logout"); // Signing out needs no session.

type Method = "get" | "post" | "put" | "patch" | "delete";
const found = [...source.matchAll(/app\.(get|post|put|patch|delete)\(\s*"([^"]+)"/g)];
const routes = found
  .map((match, index) => ({
    method: match[1] as Method,
    path: match[2].replace(/:\w+/g, "none"),
    capabilities: [
      ...source.slice(match.index, found[index + 1]?.index).matchAll(/requireCapability\(\s*response,\s*"(\w+)"/g),
    ].map((capability) => capability[1]),
  }))
  .filter((route) => !publicPaths.has(route.path) && !route.path.startsWith("/api/public/"));

const roles: Array<[PatientAccessRole, PatientAccessLevel]> = [
  ["primary_caregiver", "full_access"],
  ["secondary_caregiver", "can_log"],
  ["family_member", "view_only"],
  ["doctor", "clinical_access"],
  ["emergency_contact", "view_only"],
];

const signInAs = (accessRole: PatientAccessRole, accessLevel: PatientAccessLevel) => {
  const state = getState();
  const viewer = state.users.find((user) => user.email === "demo@carecircle.ai")!;
  const patient = state.patients[0];
  const access = {
    id: "access_test",
    patientId: patient.id,
    userId: viewer.id,
    name: viewer.name,
    email: viewer.email,
    accessRole,
    accessLevel,
    joinStatus: "active",
    permissions: normalizePatientPermissions(accessRole, accessLevel),
    capabilities: buildPatientCapabilities(accessRole, accessLevel),
  } as PatientAccessRecord;
  state.patientAccess = [access];
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const token = jwt.sign(
    { viewerId: viewer.id, viewer, patient, access, capabilities: access.capabilities, mode: "demo", expiresAt },
    env.jwtSecret,
  );
  return { Authorization: `Bearer ${token}`, "X-CareCircle-Patient-Id": patient.id };
};

describe("who can use each API route", () => {
  const app = createServer();
  beforeEach(() => {
    resetState();
    resetLimits();
  });

  it("refuses every private route without a valid sign-in", async () => {
    const forged = { Authorization: `Bearer ${jwt.sign({ viewerId: "someone" }, "not-the-real-secret")}` };
    const open: string[] = [];
    for (const { method, path } of routes) {
      const anonymous = await request(app)[method](path);
      const fake = await request(app)[method](path).set(forged);
      if (anonymous.status !== 401 || fake.status !== 401) open.push(`${method} ${path}`);
    }
    expect(routes.length).toBeGreaterThan(70);
    expect(open).toEqual([]);
  }, 30_000);

  it.each(roles)("gives a %s only what the role allows", async (role, level) => {
    const allowed = new Set<string>(buildPatientCapabilities(role, level));
    const wrong: string[] = [];
    for (const { method, path, capabilities } of routes.filter((route) => route.capabilities.length === 1)) {
      resetState();
      resetLimits();
      const response = await request(app)[method](path).set(signInAs(role, level)).send({});
      const blocked = response.status === 403;
      if (blocked === allowed.has(capabilities[0])) wrong.push(`${method} ${path} -> ${response.status}`);
    }
    expect(wrong).toEqual([]);
  }, 30_000);
});
