/** The same answer for "not yours" and "does not exist", so nobody can test which patient ids are real. */
export class PatientAccessError extends Error {
  constructor(
    public readonly status = 403,
    message = "You do not have access to this patient's record.",
    public readonly code = "patient_access",
  ) {
    super(message);
    this.name = "PatientAccessError";
  }
}
