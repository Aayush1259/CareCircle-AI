/** Made-up patients for the tests and for demo mode. Never saved to a real database. */
import { buildPatientAccessRecord, buildPatientWorkspace } from "@carecircle/shared";
import type { AppSnapshot, PatientAccessRecord, PatientRecord } from "@carecircle/shared";
import { buildDefaultSettings } from "./services/auth";
import { addWorkspace, getState } from "./store";

const isoDate = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
const isoDateTime = (offsetDays: number, hour: number, minute = 0) => {
  const value = new Date(Date.now() + offsetDays * 86_400_000);
  value.setHours(hour, minute, 0, 0);
  return value.toISOString();
};

type ShortSeed = {
  key: string;
  patient: Omit<PatientRecord, "createdAt" | "updatedAt">;
  team: Array<{ userId: string; accessRole: PatientAccessRecord["accessRole"]; accessLevel: PatientAccessRecord["accessLevel"] }>;
  medication: { name: string; doseAmount: string; purpose: string };
  journal: { title: string; body: string };
  message: string;
  task: string;
  visitPurpose: string;
  bloodPressure: [number, number];
};

const buildShortWorkspace = (base: AppSnapshot, seed: ShortSeed): AppSnapshot => {
  const { key, team } = seed;
  const patientId = seed.patient.id;
  const owner = base.users.find((user) => user.id === seed.patient.userId)!;
  const createdAt = isoDateTime(-30, 9);
  const id = (kind: string) => `${key}_${kind}`;

  const workspace = buildPatientWorkspace({
    users: base.users,
    settings: base.settings,
    patient: { ...seed.patient, createdAt, updatedAt: createdAt },
    patientAccess: team.map(({ userId, accessRole, accessLevel }) => {
      const member = base.users.find((user) => user.id === userId)!;
      return buildPatientAccessRecord({
        id: id(`access_${userId}`),
        patientId,
        userId,
        email: member.email,
        name: member.name,
        accessRole,
        accessLevel,
        invitedBy: owner.id,
        joinStatus: "active",
        inviteToken: id(`invite_${userId}`),
        createdAt,
        acceptedAt: createdAt,
        lastActive: member.lastLogin,
      });
    }),
  });

  workspace.medications = [{
    id: id("medication"),
    patientId,
    name: seed.medication.name,
    genericName: seed.medication.name,
    doseAmount: seed.medication.doseAmount,
    doseUnit: "mg",
    frequency: "once",
    timesOfDay: ["morning"],
    startDate: isoDate(-60),
    prescribingDoctor: seed.patient.primaryDoctorName,
    purpose: seed.medication.purpose,
    instructions: "Take in the morning with water.",
    pillColor: "white",
    pillShape: "round",
    refillDate: isoDate(14),
    pharmacyName: "Riverside Pharmacy",
    pharmacyPhone: "(555) 444-7788",
    isActive: true,
    createdAt,
  }];
  workspace.medicationLogs = [{
    id: id("medication_log"),
    medicationId: id("medication"),
    patientId,
    scheduledTime: isoDateTime(0, 8),
    takenAt: null,
    status: "missed",
    notes: "",
    loggedBy: owner.id,
    createdAt: isoDateTime(0, 8),
  }];
  workspace.careJournal = [{
    id: id("journal"),
    patientId,
    userId: owner.id,
    date: isoDate(-1),
    time: "18:00",
    entryTitle: seed.journal.title,
    entryBody: seed.journal.body,
    mood: 3,
    painLevel: 1,
    tags: [],
    severity: "low",
    followUpNeeded: false,
    createdAt: isoDateTime(-1, 18),
  }];
  workspace.appointments = [{
    id: id("appointment"),
    patientId,
    userId: owner.id,
    doctorName: seed.patient.primaryDoctorName,
    specialty: "Primary care",
    clinicName: "Riverside Medical Center",
    appointmentDate: isoDate(9),
    appointmentTime: "11:00",
    durationMinutes: 30,
    address: "",
    phone: seed.patient.primaryDoctorPhone,
    purpose: seed.visitPurpose,
    questionsToAsk: [],
    status: "upcoming",
    reminderSent: false,
    createdAt,
  }];
  workspace.healthVitals = [{
    id: id("vital"),
    patientId,
    loggedBy: owner.id,
    date: isoDate(-1),
    time: "08:30",
    bloodPressureSystolic: seed.bloodPressure[0],
    bloodPressureDiastolic: seed.bloodPressure[1],
    heartRate: 72,
    notes: "Morning reading.",
    createdAt: isoDateTime(-1, 8, 30),
  }];
  workspace.tasks = [{
    id: id("task"),
    patientId,
    createdBy: owner.id,
    assignedTo: owner.id,
    title: seed.task,
    description: "",
    category: "medical",
    priority: "medium",
    dueDate: isoDate(3),
    recurrence: "none",
    status: "todo",
    aiSuggested: false,
    createdAt,
  }];
  workspace.familyMessages = [{
    id: id("family_message"),
    patientId,
    userId: owner.id,
    userName: owner.name,
    messageText: seed.message,
    createdAt: isoDateTime(-1, 19),
    isPinned: false,
  }];
  workspace.activityEvents = [{
    id: id("activity"),
    patientId,
    userId: owner.id,
    type: "journal_added",
    actorName: owner.name.split(" ")[0],
    description: `added "${seed.journal.title}"`,
    createdAt: isoDateTime(-1, 18),
  }];
  workspace.emergencyProtocols = [{
    id: id("protocol"),
    patientId,
    protocolType: "fall",
    title: "Fall Response",
    steps: ["Stay calm and ask what hurts.", "Do not rush to lift them.", "Call 911 if moving feels unsafe."],
    responderNotes: [seed.patient.primaryDiagnosis],
    importantNumbers: [{ label: "Emergency", phone: "911" }, { label: owner.name, phone: owner.phone ?? "" }],
    lastUpdated: createdAt,
    shareToken: id("share"),
  }];
  workspace.notifications = [{
    id: id("notification"),
    userId: owner.id,
    patientId,
    type: "appointment",
    title: "Visit coming up",
    message: seed.visitPurpose,
    isRead: false,
    scheduledFor: isoDateTime(0, 8),
    createdAt: isoDateTime(0, 8),
  }];
  workspace.chatSessions = [{ id: id("chat_session"), patientId, userId: owner.id, title: seed.visitPurpose, createdAt, updatedAt: createdAt }];
  workspace.chatMessages = [{
    id: id("chat_message"), sessionId: id("chat_session"), patientId, userId: owner.id, role: "user", content: seed.journal.body, createdAt,
  }];
  return workspace;
};

/** Sarah looks after two patients, the doctor and nurse work with two families, and Linda's family shares nobody else. */
export const addDemoPatients = () => {
  const ellie = getState();
  const sarah = ellie.users.find((user) => user.id === "user_sarah")!;
  ellie.users.push(
  {
    id: "user_nina",
    authUserId: "auth_demo_nina",
    email: "nurse@carecircle.ai",
    name: "Nina Brooks",
    role: "secondary_caregiver",
    phone: "(555) 640-1180",
    createdAt: isoDateTime(-40, 9),
    lastLogin: isoDateTime(-1, 12, 30),
    notificationPreferences: { ...sarah.notificationPreferences },
  },
  {
    id: "user_linda",
    authUserId: "auth_demo_linda",
    email: "linda@carecircle.ai",
    name: "Linda Kim",
    role: "caregiver",
    phone: "(555) 818-0042",
    createdAt: isoDateTime(-50, 9),
    lastLogin: isoDateTime(-1, 20, 5),
    notificationPreferences: { ...sarah.notificationPreferences },
  },
  );
  ellie.settings.push(buildDefaultSettings({ id: "user_nina" }), buildDefaultSettings({ id: "user_linda" }));
  ellie.patientAccess.push(buildPatientAccessRecord({
    id: "access_007",
    patientId: ellie.patients[0].id,
    userId: "user_nina",
    email: "nurse@carecircle.ai",
    name: "Nina Brooks",
    accessRole: "nurse",
    accessLevel: "can_log",
    invitedBy: sarah.id,
    joinStatus: "active",
    inviteToken: "invite_007",
    createdAt: isoDateTime(-40, 9),
    acceptedAt: isoDateTime(-39, 9),
    lastActive: isoDateTime(-1, 12, 30),
  }));
  [
  buildShortWorkspace(ellie, {
    key: "walter",
    patient: {
      id: "patient_walter",
      userId: "user_sarah",
      name: "Walter Martinez",
      preferredName: "Walter",
      dateOfBirth: "1945-09-02",
      primaryDiagnosis: "COPD",
      secondaryConditions: ["High cholesterol"],
      primaryDoctorName: "Dr. Robert Chen",
      primaryDoctorPhone: "(555) 234-5678",
      hospitalPreference: "Riverside Medical Center",
      insuranceProvider: "UnitedHealthcare",
      insuranceId: "UHC-WALTER-DEMO",
      bloodType: "O+",
      allergies: ["Latex"],
      mobilityLevel: "Walks without help",
    },
    team: [
      { userId: "user_sarah", accessRole: "primary_caregiver", accessLevel: "full_access" },
      { userId: "user_james", accessRole: "family_member", accessLevel: "can_coordinate" },
      { userId: "user_doctor", accessRole: "doctor", accessLevel: "clinical_access" },
      { userId: "user_nina", accessRole: "nurse", accessLevel: "can_log" },
    ],
    medication: { name: "Atorvastatin", doseAmount: "20", purpose: "Helps lower cholesterol." },
    journal: { title: "Walter was short of breath on the stairs", body: "Walter rested for five minutes and felt better." },
    message: "Can someone drive Walter to his breathing test?",
    task: "Refill Walter's inhaler",
    visitPurpose: "Walter's breathing test",
    bloodPressure: [134, 82],
  }),
  buildShortWorkspace(ellie, {
    key: "grace",
    patient: {
      id: "patient_grace",
      userId: "user_linda",
      name: "Grace Kim",
      preferredName: "Grace",
      dateOfBirth: "1950-01-23",
      primaryDiagnosis: "Parkinson's disease",
      secondaryConditions: [],
      primaryDoctorName: "Dr. Robert Chen",
      primaryDoctorPhone: "(555) 234-5678",
      hospitalPreference: "Riverside Medical Center",
      insuranceProvider: "Medicare",
      insuranceId: "MED-GRACE-DEMO",
      bloodType: "B+",
      allergies: ["Ibuprofen"],
      mobilityLevel: "Uses a walker",
    },
    team: [
      { userId: "user_linda", accessRole: "primary_caregiver", accessLevel: "full_access" },
      { userId: "user_doctor", accessRole: "doctor", accessLevel: "clinical_access" },
      { userId: "user_nina", accessRole: "nurse", accessLevel: "can_log" },
    ],
    medication: { name: "Levodopa", doseAmount: "100", purpose: "Helps with stiffness and slow movement." },
    journal: { title: "Grace had a steadier morning", body: "Grace walked to the mailbox with her walker." },
    message: "Grace enjoyed the music class today.",
    task: "Book Grace's physiotherapy",
    visitPurpose: "Grace's movement review",
    bloodPressure: [118, 74],
  }),
  ].forEach(addWorkspace);
};
