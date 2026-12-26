import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";
import { createServer } from "./server";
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
