import { isDemoAccount, type UserRecord } from "@carecircle/shared";
import { forgetUser, listWorkspaces, removeWorkspace } from "../store";
import { authService } from "./auth";
import type { Identity } from "./patients";
import { persistenceService } from "./persistence";

export const DELETED_NAME = "Deleted account";

type Result = { ok: true } | { ok: false; status: 403 | 409; message: string };

/**
 * Deletes an account for good.
 *
 * - Patients that only this person looks after are deleted with everything in them.
 * - If other people still use such a patient's record, nothing is deleted. The person has to remove them first.
 * - In other families' records, care notes stay, because they belong to that patient. The name on them goes.
 */
export const deleteAccount = async (identity: Identity, viewer: UserRecord): Promise<Result> => {
  if (isDemoAccount(viewer.email)) {
    return { ok: false, status: 403, message: "This demo account is shared, so it cannot be deleted. To try this, create your own account." };
  }

  const inDatabase = identity.mode === "supabase";
  const own = inDatabase
    ? await persistenceService.loadOwnPatients(viewer.id)
    : listWorkspaces()
        .filter((workspace) => workspace.patients[0].userId === viewer.id)
        .map(({ patients: [patient], patientAccess }) => ({
          id: patient.id,
          name: patient.preferredName ?? patient.name,
          others: patientAccess.filter((record) => record.joinStatus === "active" && record.userId !== viewer.id).length,
        }));

  const shared = own.filter((patient) => patient.others > 0);
  if (shared.length) {
    const names = shared.map((patient) => patient.name).join(" and ");
    return {
      ok: false,
      status: 409,
      message: `Nothing was deleted. Other people still use the record of ${names}. Remove them on the Family page first, because deleting your account also deletes that record.`,
    };
  }

  const blank = {
    name: DELETED_NAME,
    email: `deleted-${viewer.id}@deleted.invalid`,
    authUserId: "",
    phone: undefined,
    photoUrl: undefined,
    licenseNumber: undefined,
  };
  if (inDatabase) await persistenceService.deleteAccount(viewer, own.map((patient) => patient.id), blank);
  own.forEach((patient) => removeWorkspace(patient.id));
  authService.forgetPassword(viewer.email);
  forgetUser(viewer.id, blank);
  return { ok: true };
};
