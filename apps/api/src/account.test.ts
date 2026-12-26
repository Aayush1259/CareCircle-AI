import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { demoAccounts } from "@carecircle/shared";
import { createServer } from "./server";
import { resetLimits } from "./services/limits";
import { getState, getWorkspace, listWorkspaces, resetState } from "./store";

const app = createServer();
const as = (token: string, patientId?: string) => ({
  Authorization: `Bearer ${token}`,
  ...(patientId ? { "X-CareCircle-Patient-Id": patientId } : {}),
});
const signIn = (email: string, password = "Demo1234!") => request(app).post("/api/auth/login").send({ email, password });
const remove = (token: string, confirm = "DELETE") => request(app).delete("/api/settings/account").set(as(token)).send({ confirm });
const signUp = async (name: string) => {
  const email = `${name.toLowerCase()}${round}@example.com`;
  const reply = await request(app).post("/api/auth/signup").send({ name, email, password: "Long-pass-1", role: "caregiver" });
  expect(reply.body.message ?? reply.status).toBe(201);
  const token = reply.body.session.token as string;
  const patientId = (await request(app).get("/api/patients").set(as(token))).body.patients[0].id as string;
  return { email, token, patientId, id: getState().users.find((user) => user.email === email)!.id };
};
/** Lets a person into another patient's record, as an accepted invite does. */
const join = (person: { id: string; email: string }, patientId: string) => {
  const access = getWorkspace(patientId)!.patientAccess;
  const helper = access.find((record) => record.userId !== getWorkspace(patientId)!.patients[0].userId) ?? access[0];
  access.push({ ...helper, id: `access_${person.id}_${patientId}`, userId: person.id, email: person.email, name: "Helper", joinStatus: "active" });
};

// Local passwords live longer than one test, so each test uses its own addresses.
let round = 0;

beforeEach(() => {
  round += 1;
  resetState();
  resetLimits();
});

describe("deleting an account", () => {
  it("deletes the person, their patient and their sign-in", async () => {
    const ana = await signUp("Ana");
    const before = listWorkspaces().length;
    expect((await remove(ana.token)).status).toBe(200);

    expect(getWorkspace(ana.patientId)).toBeFalsy();
    expect(listWorkspaces().length).toBe(before - 1);
    expect((await request(app).get("/api/patients").set(as(ana.token))).status).toBe(401);
    expect((await signIn(ana.email, "Long-pass-1")).status).toBeGreaterThanOrEqual(400);
    const left = JSON.stringify(listWorkspaces());
    expect(left).not.toContain(ana.email);
    expect(left).not.toContain('"Ana"');
  });

  it("lets the same email sign up again, with an empty start", async () => {
    const first = await signUp("Ana");
    await remove(first.token);
    const second = await signUp("Ana");
    expect(second.id).not.toBe(first.id);
    expect(second.patientId).not.toBe(first.patientId);
  });

  it("needs the word DELETE", async () => {
    const ana = await signUp("Ana");
    expect((await remove(ana.token, "yes")).status).toBe(400);
    expect(getWorkspace(ana.patientId)).toBeTruthy();
  });

  it("keeps care messages in another family's record, without the name", async () => {
    const ana = await signUp("Ana");
    join(ana, "patient_ellie");
    const sent = await request(app).post("/api/family/messages").set(as(ana.token, "patient_ellie")).send({ messageText: "Ellie ate lunch at noon." });
    expect(sent.status).toBe(201);
    expect((await remove(ana.token)).status).toBe(200);

    const ellie = getWorkspace("patient_ellie")!;
    const message = ellie.familyMessages.find((item) => item.messageText === "Ellie ate lunch at noon.");
    expect(message?.userName).toBe("Deleted account");
    expect(ellie.patientAccess.some((record) => record.userId === ana.id)).toBe(false);
    expect(JSON.stringify(ellie)).not.toContain(ana.email);
    expect(JSON.stringify(ellie)).not.toMatch(/\bAna\b/);
  });

  it("deletes nothing while other people still use the patient's record", async () => {
    const ana = await signUp("Ana");
    const ben = await signUp("Ben");
    join(ben, ana.patientId);
    const refused = await remove(ana.token);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain("Nothing was deleted");
    expect(getWorkspace(ana.patientId)).toBeTruthy();
    expect((await request(app).get("/api/patients").set(as(ana.token))).status).toBe(200);

    expect((await remove(ben.token)).status).toBe(200);
    expect(getWorkspace(ana.patientId)).toBeTruthy();
    expect((await remove(ana.token)).status).toBe(200);
  });
});
