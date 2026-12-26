import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";
import { createServer } from "./server";
import { emailService } from "./services/email";
import { resetLimits } from "./services/limits";
import { getState, resetState } from "./store";

const app = createServer();
const signIn = async (email = "demo@carecircle.ai", password = "Demo1234!") =>
  (await request(app).post("/api/auth/login").send({ email, password })).body.session?.token as string;
const as = (token: string) => ({ Authorization: `Bearer ${token}`, "X-CareCircle-Patient-Id": "patient_ellie" });

beforeEach(() => {
  resetState();
  resetLimits();
  vi.restoreAllMocks();
});

it("refuses a file that is not really a PDF or picture, whatever it calls itself", async () => {
  const token = await signIn();
  const before = getState().documents.length;
  const reply = await request(app).post("/api/documents/upload").set(as(token))
    .attach("file", Buffer.from("<script>alert(1)</script>"), { filename: "scan.pdf", contentType: "application/pdf" });
  expect(reply.status).toBe(400);
  expect(getState().documents.length).toBe(before);

  const photo = await request(app).post("/api/uploads/image").set(as(token))
    .attach("file", Buffer.from("<svg onload=alert(1)>"), { filename: "me.png", contentType: "image/png" });
  expect(photo.status).toBe(400);
});

it("explains when a file is too big", async () => {
  const token = await signIn();
  const reply = await request(app).post("/api/documents/upload").set(as(token))
    .attach("file", Buffer.alloc(20 * 1024 * 1024 + 1), { filename: "big.pdf", contentType: "application/pdf" });
  expect(reply.status).toBe(413);
  expect(reply.body.message).toContain("20 MB");
});

it("refuses a huge request from a visitor who has not signed in", async () => {
  const reply = await request(app).post("/api/auth/login").send({ email: "a@b.co", password: "x".repeat(300_000) });
  expect(reply.status).toBe(413);
});

it("keeps your own password when you change your email", async () => {
  const send = vi.spyOn(emailService, "send");
  const { token } = (await request(app).post("/api/auth/signup")
    .send({ name: "Ana", email: "ana@example.com", password: "Long-pass-1", role: "caregiver" })).body.session;
  const patientId = (await request(app).get("/api/patients").set({ Authorization: `Bearer ${token}` })).body.patients[0].id;
  const headers = { Authorization: `Bearer ${token}`, "X-CareCircle-Patient-Id": patientId };
  expect((await request(app).post("/api/settings/profile/email-change/request").set(headers).send({ email: "ana.new@example.com" })).status).toBe(201);
  const code = decodeURIComponent(/confirmEmail=([^"]+)"/.exec(send.mock.calls.at(-1)![2])![1]);
  expect((await request(app).post("/api/settings/profile/email-change/confirm").set(headers).send({ token: code })).status).toBe(200);

  expect(await signIn("ana.new@example.com", "Demo1234!")).toBeUndefined();
  expect(await signIn("ana.new@example.com", "Long-pass-1")).toBeTruthy();
});

it("does not say which emails have an account", async () => {
  const send = vi.spyOn(emailService, "send");
  const ask = (email: string) => request(app).post("/api/auth/password-reset/request").send({ email });
  const known = await ask("demo@carecircle.ai");
  expect(send).toHaveBeenCalledTimes(1);
  const unknown = await ask("nobody@example.com");
  expect(send).toHaveBeenCalledTimes(1);
  expect([unknown.status, unknown.body]).toEqual([known.status, known.body]);
});

it("lets a reset link work once", async () => {
  const send = vi.spyOn(emailService, "send");
  await request(app).post("/api/auth/password-reset/request").send({ email: "demo@carecircle.ai" });
  const token = decodeURIComponent(/token=([^"]+)"/.exec(send.mock.calls[0][2])![1]);
  const confirm = (password: string) => request(app).post("/api/auth/password-reset/confirm").send({ token, password });
  expect((await confirm("Demo1234!")).status).toBe(200);
  expect((await confirm("Another-1")).status).toBe(400);
});

it("shows typed text as text in emails, never as a page", async () => {
  const token = await signIn();
  const bad = '<img src=x onerror="alert(1)">';
  const appointment = getState().appointments.find((item) => item.patientId === "patient_ellie")!;
  Object.assign(appointment, { purpose: bad, specialty: bad, doctorName: bad, questionsToAsk: [bad] });
  getState().careJournal.filter((item) => item.patientId === "patient_ellie").forEach((entry) => Object.assign(entry, { entryTitle: bad, entryBody: bad }));
  getState().medications.filter((item) => item.patientId === "patient_ellie").forEach((entry) => Object.assign(entry, { name: bad, purpose: bad }));
  const send = vi.spyOn(emailService, "send");
  expect((await request(app).post(`/api/appointments/${appointment.id}/prep-summary-email`).set(as(token)).send({})).status).toBe(201);
  expect(send.mock.calls[0][2]).not.toContain("<img");
  expect(send.mock.calls[0][2]).toContain("&lt;img");
});
