import { readFileSync } from "node:fs";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AppSnapshot, type PatientSummary } from "@carecircle/shared";
import { createServer } from "./server";
import { resetLimits } from "./services/limits";
import { emailService } from "./services/email";
import { getState, getWorkspace, listWorkspaces, resetState } from "./store";
import { addDemoPatients } from "./demoPatients";

/** Reads the routes from server.ts, so a new route is covered as soon as it is added. */
const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
type Method = "get" | "post" | "put" | "patch" | "delete";
const accountRoutes = ["/api/patients", "/api/family/invite/:token/accept", "/api/health", "/api/config", "/api/settings/account"];
const routes = [...source.matchAll(/app\.(get|post|put|patch|delete)\(\s*"([^"]+)"/g)]
  .map((match) => ({ method: match[1] as Method, path: match[2] }))
  .filter(({ path }) => !path.startsWith("/api/auth/") && !path.startsWith("/api/public/") && !accountRoutes.includes(path));

const patients = { ellie: "patient_ellie", walter: "patient_walter", grace: "patient_grace" };
const people = {
  sarah: "demo@carecircle.ai",
  james: "james@carecircle.ai",
  maria: "maria@carecircle.ai",
  doctor: "doctor@carecircle.ai",
  nurse: "nurse@carecircle.ai",
  linda: "linda@carecircle.ai",
};
const team: Record<keyof typeof people, string[]> = {
  sarah: ["ellie", "walter"],
  james: ["ellie", "walter"],
  maria: ["ellie"],
  doctor: ["ellie", "walter", "grace"],
  nurse: ["ellie", "walter", "grace"],
  linda: ["grace"],
};

const app = createServer();
const signIn = async (email: string) => {
  const response = await request(app).post("/api/auth/login").send({ email, password: "Demo1234!" });
  expect(response.status).toBe(201);
  return response.body.session.token as string;
};
const as = (token: string, patientId?: string) => ({
  Authorization: `Bearer ${token}`,
  ...(patientId ? { "X-CareCircle-Patient-Id": patientId } : {}),
});

const recordLists = [
  "patientAccess", "medications", "medicationLogs", "careJournal", "documents", "appointments", "tasks",
  "emergencyProtocols", "healthVitals", "notifications", "chatSessions", "chatMessages", "familyMessages", "activityEvents",
] as const;
const recordIds = (workspace: AppSnapshot) => [
  workspace.patients[0].id,
  ...recordLists.flatMap((name) => (workspace[name] as Array<{ id: string }>).map((record) => record.id)),
];
/** Everything about one patient that must never show up in another patient's reply. */
const secrets = (workspace: AppSnapshot) => [
  ...recordIds(workspace),
  workspace.patients[0].name,
  ...workspace.medications.map((item) => item.name),
  ...workspace.careJournal.map((item) => item.entryBody),
  ...workspace.familyMessages.map((item) => item.messageText),
];

beforeEach(() => {
  resetState();
  addDemoPatients();
  resetLimits();
  vi.restoreAllMocks();
});

describe("one person, many patients", () => {
  it.each(Object.keys(people) as Array<keyof typeof people>)("%s sees only their own patients", async (person) => {
    const token = await signIn(people[person]);
    const { body } = await request(app).get("/api/patients").set(as(token));
    expect(body.patients.map((item: PatientSummary) => item.id).sort()).toEqual(
      team[person].map((name) => patients[name as keyof typeof patients]).sort(),
    );
    expect(Object.keys(body.patients[0]).sort()).toEqual(["accessRole", "id", "name"]);
  });

  it("gives one person a different role for each patient", async () => {
    const token = await signIn(people.james);
    const ellie = await request(app).get("/api/bootstrap").set(as(token, patients.ellie));
    const walter = await request(app).get("/api/bootstrap").set(as(token, patients.walter));
    expect([ellie.body.viewerAccess.accessRole, walter.body.viewerAccess.accessRole]).toEqual(["secondary_caregiver", "family_member"]);

    const add = (patientId: string) =>
      request(app).post("/api/medications").set(as(token, patientId)).send({ name: "Test", doseAmount: "1" });
    expect((await add(patients.ellie)).status).toBe(201);
    expect((await add(patients.walter)).status).toBe(403);
  });

  it("asks which patient a change is for instead of guessing", async () => {
    const token = await signIn(people.sarah);
    const send = (patientId?: string) =>
      request(app).post("/api/tasks").set(as(token, patientId)).send({ title: "Call the pharmacy", dueDate: "2027-01-05" });
    expect((await send()).body.code).toBe("choose_patient");
    expect((await send(patients.walter)).body.task.patientId).toBe(patients.walter);
    expect(getWorkspace(patients.ellie)!.tasks.some((task) => task.title === "Call the pharmacy")).toBe(false);
  });

  it("lets a caregiver add a patient that nobody else can open", async () => {
    const token = await signIn(people.sarah);
    const added = await request(app).post("/api/patients").set(as(token)).send({ name: "Rosa Martinez", dateOfBirth: "1952-03-04" });
    expect(added.status).toBe(201);
    const id = added.body.patient.id;
    const record = await request(app).get("/api/bootstrap").set(as(token, id));
    expect(record.body.patient.name).toBe("Rosa Martinez");
    expect(record.body.patients).toHaveLength(3);
    expect(record.body.data.medications).toEqual([]);
    for (const person of ["james", "doctor", "nurse", "linda"] as const) {
      expect((await request(app).get("/api/bootstrap").set(as(await signIn(people[person]), id))).status).toBe(403);
    }
  });

  it("refuses bad patient details and patients added by a doctor", async () => {
    const token = await signIn(people.sarah);
    for (const body of [{}, { name: "A" }, { name: "A", dateOfBirth: "soon" }, { name: "A", dateOfBirth: "2999-01-01" }, { name: { a: 1 }, dateOfBirth: "1950-01-01" }]) {
      expect((await request(app).post("/api/patients").set(as(token)).send(body)).status).toBe(400);
    }
    const doctor = await signIn(people.doctor);
    expect((await request(app).post("/api/patients").set(as(doctor)).send({ name: "A", dateOfBirth: "1950-01-01" })).status).toBe(403);
  });
});

describe("no patient's data reaches the wrong person", () => {
  it("refuses every route for a patient who is not theirs, and changes nothing", async () => {
    const outsiders = [["linda", "ellie"], ["linda", "walter"], ["sarah", "grace"], ["james", "grace"], ["maria", "walter"]] as const;
    const open: string[] = [];
    expect(routes.length).toBeGreaterThan(70);
    for (const [person, patient] of outsiders) {
      const token = await signIn(people[person]);
      const target = getWorkspace(patients[patient])!;
      const before = JSON.stringify({ ...target, securityAuditLogs: [], users: [] });
      for (const { method, path } of routes) {
        const id = target.medications[0].id;
        const response = await request(app)[method](path.replace(/:\w+/g, id)).set(as(token, patients[patient])).send({ status: "done" });
        if (response.status !== 403 || response.body.code !== "patient_access") open.push(`${person} ${method} ${path} -> ${response.status}`);
      }
      expect(JSON.stringify({ ...target, securityAuditLogs: [], users: [] })).toBe(before);
    }
    expect(open).toEqual([]);
  }, 60_000);

  it("gives the same answer for a real patient and one that does not exist", async () => {
    const token = await signIn(people.linda);
    const real = await request(app).get("/api/bootstrap").set(as(token, patients.ellie));
    const fake = await request(app).get("/api/bootstrap").set(as(token, "patient_nobody"));
    expect([real.status, real.body]).toEqual([fake.status, fake.body]);
  });

  it("never finds another patient's record by its id, even for someone on both teams", async () => {
    const found: string[] = [];
    const withId = routes.filter(({ path }) => path.includes("/:"));
    expect(withId.length).toBeGreaterThan(15);
    for (const person of ["sarah", "nurse", "doctor"] as const) {
      resetState();
      addDemoPatients();
      const token = await signIn(people[person]);
      const other = getWorkspace(patients.walter)!;
      const before = JSON.stringify({ ...other, securityAuditLogs: [], users: [] });
      for (const id of recordIds(other)) {
        for (const { method, path } of withId) {
          resetLimits();
          const response = await request(app)[method](path.replace(/:\w+/, id)).set(as(token, patients.ellie)).send({ status: "done", content: "hi", notes: "hi" });
          if (response.status < 400) found.push(`${person} ${method} ${path} ${id} -> ${response.status}`);
        }
      }
      expect(JSON.stringify({ ...other, securityAuditLogs: [], users: [] })).toBe(before);
    }
    expect(found).toEqual([]);
  }, 60_000);

  it("never mentions one patient while another is open, on any page, for any person", async () => {
    const leaks: string[] = [];
    let read = 0;
    for (const person of Object.keys(people) as Array<keyof typeof people>) {
      const token = await signIn(people[person]);
      for (const open of team[person]) {
        const others = listWorkspaces().filter((item) => item.patients[0].id !== patients[open as keyof typeof patients]);
        for (const { method, path } of routes.filter((route) => route.method === "get" && !route.path.includes("/:"))) {
          const response = await request(app)[method](path).set(as(token, patients[open as keyof typeof patients]));
          if (response.status !== 200) continue;
          read += 1;
          const { patients: _ownList, ...body } = response.body ?? {};
          const text = Buffer.isBuffer(response.body) ? response.body.toString("latin1") : JSON.stringify(body) + (response.text ?? "").replace(/"patients":\[\{"id":"patient_\w+","name[^\]]*\]/, "");
          for (const secret of others.flatMap(secrets)) {
            if (text.includes(secret)) leaks.push(`${person} ${path} (${open} open) shows ${secret}`);
          }
        }
      }
    }
    expect(read).toBeGreaterThan(100);
    expect(leaks).toEqual([]);
  }, 60_000);

  it("keeps patients apart when requests arrive at the same moment", async () => {
    const [sarah, linda, nurse] = await Promise.all([signIn(people.sarah), signIn(people.linda), signIn(people.nurse)]);
    const jobs = Array.from({ length: 60 }, (_, index) => {
      const [token, patientId] = [[sarah, patients.ellie], [sarah, patients.walter], [linda, patients.grace], [nurse, patients.walter]][index % 4];
      return request(app).post("/api/vitals").set(as(token, patientId)).send({ date: "2026-12-22", notes: `for ${patientId}` });
    });
    const results = await Promise.all(jobs);
    expect(results.every((response) => response.status === 201)).toBe(true);
    for (const workspace of listWorkspaces()) {
      const id = workspace.patients[0].id;
      const written = workspace.healthVitals.filter((entry) => entry.notes?.startsWith("for "));
      expect(written.length).toBe(15 * (id === patients.walter ? 2 : 1));
      expect(written.every((entry) => entry.notes === `for ${id}` && entry.patientId === id)).toBe(true);
    }
  });

  it("stops access the moment it is removed, even with a sign-in from before", async () => {
    const nurse = await signIn(people.nurse);
    const sarah = await signIn(people.sarah);
    expect((await request(app).get("/api/medications").set(as(nurse, patients.walter))).status).toBe(200);
    const access = getWorkspace(patients.walter)!.patientAccess.find((record) => record.userId === "user_nina")!;
    await request(app).patch(`/api/settings/access/${access.id}`).set(as(sarah, patients.walter)).send({ joinStatus: "revoked" }).expect(200);

    expect((await request(app).get("/api/medications").set(as(nurse, patients.walter))).status).toBe(403);
    expect((await request(app).get("/api/auth/session").set(as(nurse, patients.walter))).status).toBe(403);
    expect((await request(app).get("/api/medications").set(as(nurse, patients.grace))).status).toBe(200);
  });

  it("puts no health details or permissions in the sign-in token", async () => {
    const token = await signIn(people.sarah);
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    expect(Object.keys(payload).sort()).toEqual(["exp", "expiresAt", "iat", "mode", "viewerId"]);
  });

  it("tells the family when somebody without access tried", async () => {
    await request(app).get("/api/bootstrap").set(as(await signIn(people.linda), patients.ellie)).expect(403);
    const { body } = await request(app).get("/api/bootstrap").set(as(await signIn(people.sarah), patients.ellie));
    expect(body.data.securityAuditLogs.some((log: { action: string; userId: string }) => log.action === "access_denied" && log.userId === "user_linda")).toBe(true);
  });
});

describe("what each role sees of one patient", () => {
  it("lets a nurse record care but not change medicines, sharing, insurance or exports", async () => {
    const token = await signIn(people.nurse);
    const on = as(token, patients.grace);
    const { body } = await request(app).get("/api/bootstrap").set(on);
    expect(body.viewerAccess.accessRole).toBe("nurse");
    expect([body.patient.insuranceId, body.patient.insuranceProvider]).toEqual(["", ""]);
    const medicine = getWorkspace(patients.grace)!.medications[0].id;
    expect((await request(app).post(`/api/medications/${medicine}/log`).set(on).send({ status: "taken" })).status).toBe(201);
    expect((await request(app).post("/api/vitals").set(on).send({ date: "2026-12-22", heartRate: 70 })).status).toBe(201);
    for (const [method, path] of [["patch", `/api/medications/${medicine}`], ["post", "/api/family/invite"], ["put", "/api/settings/patient"], ["get", "/api/settings/export/csv"], ["post", "/api/onboarding"], ["get", "/api/settings/access"]] as const) {
      expect([path, (await request(app)[method](path).set(on).send({ email: "a@b.co" })).status]).toEqual([path, 403]);
    }
  });

  it("hides insurance and invite links from everyone who should not have them, on every page", async () => {
    const shown: string[] = [];
    for (const person of ["james", "maria", "doctor", "nurse"] as const) {
      const token = await signIn(people[person]);
      for (const { path } of routes.filter((route) => route.method === "get" && !route.path.includes("/:"))) {
        const { text, status } = await request(app).get(path).set(as(token, patients.ellie));
        if (status === 200 && /UHC-7823941|"inviteToken":"[^"]+"/.test(text ?? "")) shown.push(`${person} ${path}`);
      }
    }
    expect(shown).toEqual([]);
  });

  it("gives a family member the same shortened view from the lists as from the home page", async () => {
    const on = as(await signIn(people.maria), patients.ellie);
    const { medications } = (await request(app).get("/api/medications").set(on)).body;
    expect(medications.length).toBeGreaterThan(0);
    expect(medications.every((item: { purpose: string }) => item.purpose === "")).toBe(true);
  });

  it("keeps assistant chats private to the person who wrote them", async () => {
    const on = as(await signIn(people.james), patients.ellie);
    const chat = getState().chatSessions[0];
    expect((await request(app).get(`/api/care-chat/sessions/${chat.id}/messages`).set(on)).status).toBe(404);
    expect((await request(app).post(`/api/care-chat/sessions/${chat.id}/messages`).set(on).send({ content: "hi" })).status).toBe(404);
  });
});

describe("accounts and invites", () => {
  const signUp = async (email: string, role = "caregiver") =>
    (await request(app).post("/api/auth/signup").send({ name: "New Person", email, password: "Long-pass-1", role })).body.session;

  it("starts a new account with an empty record, never somebody else's", async () => {
    for (const role of ["caregiver", "doctor", "family_member"]) {
      const session = await signUp(`new-${role}@example.com`, role);
      const { body } = await request(app).get("/api/bootstrap").set(as(session.token));
      expect(body.patients).toHaveLength(1);
      expect(Object.values(patients)).not.toContain(body.patient.id);
      expect(body.data.careJournal).toEqual([]);
    }
  });

  const invite = async (email: string, role: string) => {
    const send = vi.spyOn(emailService, "send");
    const sarah = as(await signIn(people.sarah), patients.walter);
    const { body } = await request(app).post("/api/family/invite").set(sarah).send({ email, role }).expect(201);
    return { sarah, id: body.invite.id as string, token: body.invite.inviteToken as string, email: String(send.mock.calls.at(-1)) };
  };

  it("adds an invited doctor to that one patient only", async () => {
    const { token, email } = await invite("invited-doctor@example.com", "doctor");
    expect(email).toContain(`/invite/${token}`);
    expect(email).not.toContain("Walter");
    const session = await signUp("invited-doctor@example.com", "doctor");
    const accepted = await request(app).post(`/api/family/invite/${token}/accept`).set(as(session.token)).expect(200);
    expect(accepted.body.invite).toEqual({ patientId: patients.walter, accessRole: "doctor" });
    const { body } = await request(app).get("/api/patients").set(as(session.token));
    expect(body.patients).toEqual([{ id: patients.walter, name: "Walter", accessRole: "doctor" }]);
  });

  it("refuses an invite for another email, after it was cancelled, and after seven days", async () => {
    const accept = async (token: string, email: string) =>
      (await request(app).post(`/api/family/invite/${token}/accept`).set(as((await signUp(email)).token))).status;

    const wrong = await invite("right@example.com", "nurse");
    expect(await accept(wrong.token, "wrong@example.com")).toBe(403);

    const cancelled = await invite("cancelled@example.com", "nurse");
    await request(app).patch(`/api/settings/access/${cancelled.id}`).set(cancelled.sarah).send({ joinStatus: "revoked" }).expect(200);
    expect(await accept(cancelled.token, "cancelled@example.com")).toBe(404);

    const old = await invite("late@example.com", "nurse");
    getWorkspace(patients.walter)!.patientAccess.find((record) => record.id === old.id)!.createdAt = new Date(Date.now() - 8 * 86_400_000).toISOString();
    expect(await accept(old.token, "late@example.com")).toBe(404);
  });

  it("does not let anyone take over an invite by changing their email", async () => {
    const { token } = await invite("target@example.com", "nurse");
    const session = await signUp("attacker@example.com");
    await request(app).post("/api/onboarding").set(as(session.token)).send({ account: { name: "X", email: "target@example.com", role: "doctor" } });
    expect((await request(app).post(`/api/family/invite/${token}/accept`).set(as(session.token))).status).toBe(403);
  });

  it("keeps the primary caregiver on the record", async () => {
    const sarah = as(await signIn(people.sarah), patients.walter);
    expect((await request(app).delete("/api/family/members/walter_access_user_sarah").set(sarah)).status).toBe(403);
  });

  it("shares one emergency sheet by a private link, without insurance details", async () => {
    const sarah = as(await signIn(people.sarah), patients.ellie);
    const { body } = await request(app).post("/api/emergency/share-link").set(sarah).send({});
    const path = new URL(body.url).pathname;
    const shared = await request(app).get(path);
    expect(shared.body.patient.name).toBe(getState().patients[0].name);
    expect(shared.text).not.toMatch(/UHC|insurance/i);
    expect(path.split("/").pop()!.length).toBeGreaterThan(30);
    expect((await request(app).get("/api/public/emergency/patient_ellie")).status).toBe(404);
  });

  it("cancels a lost emergency link at once, for that patient only", async () => {
    const link = async (auth: Record<string, string>) =>
      new URL((await request(app).post("/api/emergency/share-link").set(auth).send({})).body.url).pathname;
    const sarah = as(await signIn(people.sarah), patients.ellie);
    const linda = as(await signIn(people.linda), patients.grace);
    const maria = as(await signIn(people.maria), patients.ellie);
    const [lost, other] = [await link(sarah), await link(linda)];

    expect((await request(app).post("/api/emergency/share-link/cancel").set(maria).send({})).status).toBe(403);
    expect((await request(app).get(lost)).status).toBe(200);

    expect((await request(app).post("/api/emergency/share-link/cancel").set(sarah).send({})).status).toBe(200);
    expect((await request(app).get(lost)).status).toBe(404);
    expect((await request(app).get(await link(sarah))).status).toBe(200);
    expect((await request(app).get(other)).status).toBe(200);
  });
});

describe("settings", () => {
  // The settings pages were blank for accounts without saved choices.
  it.each(["demo", "james", "maria", "doctor", "nurse", "linda"])("%s always gets their own settings", async (name) => {
    const login = await request(app).post("/api/auth/login").send({ email: `${name}@carecircle.ai`, password: "Demo1234!" });
    const auth = { Authorization: `Bearer ${login.body.session.token}` };
    const { body } = await request(app).get("/api/patients").set(auth);
    for (const patient of body.patients) {
      const opened = await request(app).get("/api/bootstrap").set({ ...auth, "X-CareCircle-Patient-Id": patient.id });
      expect(opened.body.data.settings.map((item: { userId: string }) => item.userId)).toEqual([opened.body.viewer.id]);
    }
  });
});
