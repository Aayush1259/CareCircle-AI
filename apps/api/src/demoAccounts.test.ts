import request from "supertest";
import { beforeEach, expect, it } from "vitest";
import { addDemoPatients } from "./demoPatients";
import { createServer } from "./server";
import { resetLimits } from "./services/limits";
import { listWorkspaces, resetState } from "./store";

const app = createServer();
const signIn = (email: string) => request(app).post("/api/auth/login").send({ email, password: "Demo1234!" });

beforeEach(() => {
  resetState();
  addDemoPatients();
  resetLimits();
});

it.each(["demo", "james", "maria", "doctor", "nurse", "linda"])("keeps the shared %s account for everyone", async (name) => {
  const email = `${name}@carecircle.ai`;
  const headers = { Authorization: `Bearer ${(await signIn(email)).body.session.token}` };
  const patients = listWorkspaces().length;

  const deleted = await request(app).delete("/api/settings/account").set(headers).send({ confirm: "DELETE" });
  expect(deleted.status).toBe(403);
  expect(deleted.body.message).toContain("create your own account");
  const patientId = (await request(app).get("/api/patients").set(headers)).body.patients[0].id;
  const moved = await request(app).post("/api/settings/profile/email-change/request")
    .set({ ...headers, "X-CareCircle-Patient-Id": patientId }).send({ email: "mine@example.com" });
  expect(moved.status).toBe(403);

  expect(listWorkspaces().length).toBe(patients);
  expect((await signIn(email)).status).toBe(201);
});
