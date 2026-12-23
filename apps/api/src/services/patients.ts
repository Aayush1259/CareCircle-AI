import {
  buildPatientAccessRecord,
  buildPatientWorkspace,
  inviteExpiresAt,
  type AppSettingsRecord,
  type AppSnapshot,
  type PatientAccessRecord,
  type PatientAccessRole,
  type PatientRecord,
  type PatientSummary,
  type UserRecord,
} from "@carecircle/shared";
import { addWorkspace, getState, getWorkspace, listWorkspaces, nextId } from "../store";
import { PatientAccessError } from "./accessError";
import { persistenceService } from "./persistence";

/** Who is asking. What they may do is looked up again on every request, never read from the sign-in token. */
export interface Identity {
  viewerId: string;
  mode: "demo" | "supabase";
  token: string;
  expiresAt: string;
}

const setupDiagnoses = ["Care setup in progress", "Clinical profile setup in progress"];
const maxOwnPatients = 10;

const activeAccess = (workspace: AppSnapshot, viewerId: string) =>
  workspace.patientAccess.find((record) => record.userId === viewerId && record.joinStatus === "active");

const findRecords = async (identity: Identity): Promise<Array<{ patient: PatientRecord; accessRole: PatientAccessRole }>> => {
  const records =
    identity.mode === "supabase"
      ? await persistenceService.loadPatientsFor(identity.viewerId)
      : listWorkspaces().flatMap((workspace) => {
          const access = activeAccess(workspace, identity.viewerId);
          return access ? [{ patient: workspace.patients[0], accessRole: access.accessRole }] : [];
        });
  // The empty record made at sign-up only matters until the person has a real one.
  const real = records.filter(({ patient }) => !setupDiagnoses.includes(patient.primaryDiagnosis));
  return real.length ? real : records;
};

export const listPatients = async (identity: Identity): Promise<PatientSummary[]> =>
  (await findRecords(identity)).map(({ patient, accessRole }) => ({
    id: patient.id,
    name: patient.preferredName ?? patient.name,
    accessRole,
  }));

/** The only way a request gets a patient's record. It refuses instead of choosing a different patient. */
export const openPatient = async (identity: Identity, requestedPatientId?: string | null): Promise<AppSnapshot> => {
  const patientId = requestedPatientId || (await findRecords(identity))[0]?.patient.id;
  if (!patientId) throw new PatientAccessError();
  if (identity.mode === "supabase") return persistenceService.loadRequestSnapshot(identity.viewerId, patientId);

  const workspace = getWorkspace(patientId);
  if (!workspace || !activeAccess(workspace, identity.viewerId)) throw new PatientAccessError();
  return workspace;
};

export const createWorkspace = async (
  viewer: UserRecord,
  patient: PatientRecord,
  role: { accessRole: PatientAccessRole; accessLevel: PatientAccessRecord["accessLevel"] },
  mode: Identity["mode"],
  /** Only for a new account, so adding a patient never resets someone's display choices. */
  settings?: AppSettingsRecord,
) => {
  const now = new Date().toISOString();
  const access = buildPatientAccessRecord({
    id: nextId("access"),
    patientId: patient.id,
    userId: viewer.id,
    email: viewer.email,
    name: viewer.name,
    ...role,
    invitedBy: viewer.id,
    joinStatus: "active",
    inviteToken: nextId("invite"),
    createdAt: now,
    acceptedAt: now,
    lastActive: now,
  });
  const shared = getState();
  if (settings && !shared.settings.some((item) => item.userId === viewer.id)) shared.settings.unshift(settings);

  if (mode === "supabase") {
    await persistenceService.persistPatient(patient);
    await persistenceService.persistPatientAccess(access);
    if (settings) await persistenceService.persistSettings(settings);
  } else {
    addWorkspace(buildPatientWorkspace({ users: shared.users, settings: shared.settings, patient, patientAccess: [access] }));
  }
  return patient;
};

export const canAddPatient = async (identity: Identity) => {
  const own = (await findRecords(identity)).filter(({ patient }) => patient.userId === identity.viewerId);
  return own.length < maxOwnPatients;
};

/** Turns a pending invite into access. Works once, before it expires, for the invited email only. */
export const acceptInvite = async (identity: Identity, viewer: UserRecord, token: string) => {
  const notFound = () => new PatientAccessError(404, "This invite is no longer valid. Please ask for a new one.", "invite");
  const workspace = listWorkspaces().find((item) => item.patientAccess.some((record) => record.inviteToken === token));
  const invite =
    identity.mode === "supabase"
      ? await persistenceService.loadInvite(token)
      : workspace?.patientAccess.find((record) => record.inviteToken === token);
  if (!invite) throw notFound();
  if (invite.email.toLowerCase() !== viewer.email.toLowerCase()) {
    throw new PatientAccessError(403, "Please sign in with the invited email address to accept this invite.", "invite");
  }
  if (invite.joinStatus === "active" && invite.userId === viewer.id) return invite;
  if (invite.joinStatus !== "pending" || inviteExpiresAt(invite) < new Date().toISOString()) throw notFound();

  const now = new Date().toISOString();
  const accepted: PatientAccessRecord = {
    ...invite,
    joinStatus: "active",
    userId: viewer.id,
    name: viewer.name,
    email: viewer.email,
    lastActive: now,
    acceptedAt: now,
    updatedAt: now,
  };
  if (identity.mode === "supabase") {
    if (!(await persistenceService.acceptInvite(accepted))) throw notFound();
    return accepted;
  }

  if (activeAccess(workspace!, viewer.id)) {
    throw new PatientAccessError(409, "You already have access to this patient.", "invite");
  }
  workspace!.patientAccess = [
    accepted,
    ...workspace!.patientAccess.filter((record) => record.id !== invite.id && record.userId !== viewer.id),
  ];
  return accepted;
};

/** Finds one emergency sheet by its private link, and only the details a responder needs. */
export const findEmergencyShare = async (shareToken: string) => {
  const local = listWorkspaces().find((item) => item.emergencyProtocols.some((record) => record.shareToken === shareToken));
  const found = local
    ? { patient: local.patients[0], protocol: local.emergencyProtocols.find((record) => record.shareToken === shareToken)! }
    : await persistenceService.loadEmergencyShare(shareToken);
  if (!found) return null;
  const { patient, protocol } = found;
  return {
    protocol,
    patient: {
      name: patient.name,
      preferredName: patient.preferredName,
      dateOfBirth: patient.dateOfBirth,
      bloodType: patient.bloodType,
      allergies: patient.allergies,
      primaryDiagnosis: patient.primaryDiagnosis,
      secondaryConditions: patient.secondaryConditions,
      primaryDoctorName: patient.primaryDoctorName,
      primaryDoctorPhone: patient.primaryDoctorPhone,
    },
  };
};
