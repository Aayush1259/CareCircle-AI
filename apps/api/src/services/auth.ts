import crypto from "node:crypto";
import { promisify } from "node:util";
import jwt from "jsonwebtoken";
import type {
  AppSettingsRecord,
  AuthSession,
  NotificationPreferences,
  PatientAccessRecord,
  PatientAccessRole,
  PatientRecord,
  AppSnapshot,
  UserRecord,
  UserRole,
} from "@carecircle/shared";
import { demoAccounts, isDemoAccount } from "@carecircle/shared";
import { env, featureFlags } from "../env";
import { getState, getViewer, nextId, visiblePatient } from "../store";
import { emailService } from "./email";
import { createWorkspace, listPatients, openPatient, type Identity } from "./patients";
import { persistenceService } from "./persistence";
import { supabaseAdmin, supabasePublic } from "./supabase";

const sessionDurationMs = 1000 * 60 * 60 * 24 * 7;
/** A problem the person can fix, such as a wrong password. Its message is safe to show. */
export class AuthError extends Error {
  constructor(public readonly status: 400 | 401, message: string) {
    super(message);
    this.name = "AuthError";
  }
}

/** Only for the made-up people in the demo. Everyone else has to choose a password. */
const defaultPassword = "Demo1234!";
const passwordResetLifetimeMs = 1000 * 60 * 60;

/** Only who signed in. No health details, and no permissions that could be out of date. */
interface TokenPayload {
  viewerId: string;
  mode: "demo" | "supabase";
  expiresAt: string;
}

interface SignupInput {
  name: string;
  email: string;
  password: string;
  role: UserRole;
  licenseNumber?: string;
}

interface PasswordResetRequest {
  email: string;
}

interface PasswordResetTokenRecord {
  email: string;
  authUserId?: string;
  expiresAt: number;
}

interface OAuthExchangeInput {
  accessToken: string;
  role?: UserRole;
  licenseNumber?: string;
  name?: string;
}

/** Scrambled passwords (scrypt), kept only for accounts that Supabase does not look after. */
const localPasswords = new Map<string, string>();
const passwordResetTokens = new Map<string, PasswordResetTokenRecord>();

const normalizeEmail = (value: string) => value.trim().toLowerCase();

const normalizeRole = (value?: string): UserRole => {
  if (
    value === "primary_caregiver" ||
    value === "secondary_caregiver" ||
    value === "family_member" ||
    value === "doctor" ||
    value === "admin" ||
    value === "caregiver"
  ) {
    return value;
  }
  return "caregiver";
};

const cloneNotificationPreferences = (): NotificationPreferences => ({ ...getViewer().notificationPreferences });

const hasAccount = (email: string) => {
  const normalizedEmail = normalizeEmail(email);
  return Boolean(
    getState().users.find((user) => user.email.toLowerCase() === normalizedEmail) ||
      localPasswords.has(normalizedEmail),
  );
};

const scrypt = promisify(crypto.scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;

const scramble = async (password: string, salt = crypto.randomBytes(16)) =>
  `${salt.toString("hex")}:${(await scrypt(password, salt, 32)).toString("hex")}`;

const setLocalPassword = async (email: string, password: string) => {
  localPasswords.set(normalizeEmail(email), await scramble(password));
};

const defaultPasswordHash = scramble(defaultPassword);
/** Compared when there is no account, so a wrong email takes as long as a wrong password. */
const nobodysPassword = scramble(crypto.randomUUID());

const isLocalPassword = async (email: string, password: string) => {
  const demoAccount = isDemoAccount(email) ? await defaultPasswordHash : undefined;
  const saved = localPasswords.get(email) ?? demoAccount;
  const [salt, expected] = (saved ?? (await nobodysPassword)).split(":");
  const given = await scrypt(password, Buffer.from(salt, "hex"), 32);
  return crypto.timingSafeEqual(given, Buffer.from(expected, "hex")) && Boolean(saved);
};

const isBuiltInDemoAccount = (email: string) =>
  demoAccounts.some((account) => account.email.toLowerCase() === normalizeEmail(email));

const resolveAccessRole = (role: UserRole): PatientAccessRole => {
  if (role === "doctor") return "doctor";
  if (role === "secondary_caregiver") return "secondary_caregiver";
  if (role === "admin" || role === "caregiver" || role === "primary_caregiver") return "primary_caregiver";
  return "family_member";
};

const resolveAccessLevel = (role: UserRole): PatientAccessRecord["accessLevel"] => {
  if (role === "doctor") return "clinical_access";
  if (role === "secondary_caregiver") return "can_log";
  if (role === "admin" || role === "caregiver" || role === "primary_caregiver") return "full_access";
  return "can_coordinate";
};

const tokenExpiryFromJwt = (token: string) => {
  const decoded = jwt.decode(token);
  if (decoded && typeof decoded === "object" && typeof decoded.exp === "number") {
    return new Date(decoded.exp * 1000).toISOString();
  }
  return new Date(Date.now() + sessionDurationMs).toISOString();
};

const identifySupabaseToken = async (token: string): Promise<Identity | null> => {
  const authClient = supabaseAdmin ?? supabasePublic;
  if (!featureFlags.supabaseEnabled || !authClient) return null;

  try {
    const { data, error } = await authClient.auth.getUser(token);
    const normalizedEmail = normalizeEmail(data.user?.email ?? "");
    if (error || !data.user?.id || !normalizedEmail) return null;
    const viewer = await persistenceService.loadUserByAuthIdentity(data.user.id, normalizedEmail);
    return viewer ? { viewerId: viewer.id, mode: "supabase", token, expiresAt: tokenExpiryFromJwt(token) } : null;
  } catch {
    return null;
  }
};

export const buildDefaultSettings = (viewer: Pick<UserRecord, "id">): AppSettingsRecord => ({
  userId: viewer.id,
  display: {
    fontSize: "normal",
    colorTheme: "teal",
    dashboardLayout: "detailed",
    highContrast: false,
  },
  updatedAt: new Date().toISOString(),
  helpLinks: [],
});

const buildStarterPatient = (viewer: UserRecord): PatientRecord => {
  const now = new Date().toISOString();
  const patientLabel = viewer.role === "doctor" ? "New patient" : "Your loved one";
  const diagnosisLabel = viewer.role === "doctor" ? "Clinical profile setup in progress" : "Care setup in progress";

  return {
    id: nextId("patient"),
    userId: viewer.id,
    name: patientLabel,
    preferredName: viewer.role === "doctor" ? "Patient" : "Loved one",
    dateOfBirth: "1950-01-01",
    primaryDiagnosis: diagnosisLabel,
    secondaryConditions: [],
    primaryDoctorName: viewer.role === "doctor" ? viewer.name : "",
    primaryDoctorPhone: "",
    hospitalPreference: "",
    insuranceProvider: "",
    insuranceId: "",
    bloodType: "",
    allergies: [],
    mobilityLevel: "",
    createdAt: now,
    updatedAt: now,
  };
};

/** A new account starts with an empty record of its own, never with somebody else's. */
const openOrCreateRecord = async (identity: Identity, viewer: UserRecord): Promise<AppSnapshot> => {
  if ((await listPatients(identity)).length === 0) {
    await createWorkspace(
      viewer,
      buildStarterPatient(viewer),
      { accessRole: resolveAccessRole(viewer.role), accessLevel: resolveAccessLevel(viewer.role) },
      identity.mode,
      buildDefaultSettings(viewer),
    );
  }
  return openPatient(identity);
};

const describeSession = (identity: Identity, snapshot: AppSnapshot): AuthSession => {
  const viewer = snapshot.users.find((user) => user.id === identity.viewerId)!;
  const access =
    snapshot.patientAccess.find((record) => record.userId === viewer.id && record.joinStatus === "active") ?? null;
  return {
    token: identity.token,
    viewer,
    patient: visiblePatient(snapshot.patients[0], access),
    access: access && { ...access, inviteToken: "" },
    capabilities: access?.capabilities ?? [],
    mode: identity.mode,
    expiresAt: identity.expiresAt,
  };
};

const buildSession = async (viewer: UserRecord, mode: "demo" | "supabase"): Promise<AuthSession> => {
  const expiresAt = new Date(Date.now() + sessionDurationMs).toISOString();
  const token = jwt.sign({ viewerId: viewer.id, mode, expiresAt } satisfies TokenPayload, env.jwtSecret, {
    expiresIn: "7d",
  });
  const identity: Identity = { viewerId: viewer.id, mode, token, expiresAt };
  return describeSession(identity, await openOrCreateRecord(identity, viewer));
};

const createViewer = (input: {
  authUserId: string;
  email: string;
  name: string;
  role: UserRole;
  licenseNumber?: string;
}) => {
  const existing = getState().users.find((user) => user.email.toLowerCase() === normalizeEmail(input.email));
  if (existing) {
    existing.authUserId = input.authUserId;
    existing.name = input.name || existing.name;
    existing.role = input.role;
    if (input.licenseNumber) {
      existing.licenseNumber = input.licenseNumber;
    }
    existing.lastLogin = new Date().toISOString();
    return existing;
  }

  const viewer: UserRecord = {
    id: nextId("user"),
    authUserId: input.authUserId,
    email: input.email,
    name: input.name,
    role: input.role,
    licenseNumber: input.licenseNumber,
    createdAt: new Date().toISOString(),
    lastLogin: new Date().toISOString(),
    notificationPreferences: cloneNotificationPreferences(),
  };
  getState().users.unshift(viewer);
  return viewer;
};

const ensureViewerInState = (viewer: UserRecord) => {
  const existing = getState().users.find((user) => user.id === viewer.id);
  if (existing) {
    Object.assign(existing, viewer);
    return existing;
  }

  getState().users.unshift(viewer);
  return viewer;
};

const getPasswordResetLink = (token: string) =>
  `${env.frontendUrl.replace(/\/+$/, "")}/reset-password?token=${encodeURIComponent(token)}`;

export const authService = {
  async login(email: string, password: string) {
    const normalizedEmail = normalizeEmail(email);
    const localViewer = getState().users.find((user) => user.email.toLowerCase() === normalizedEmail);

    if (featureFlags.supabaseEnabled && supabasePublic) {
      const { data, error } = await supabasePublic.auth.signInWithPassword({
        email: normalizedEmail,
        password,
      });

      if (!error && data.user) {
        const metadata = (data.user.user_metadata ?? {}) as {
          full_name?: string;
          role?: string;
          license_number?: string;
        };
        const persistedViewer = await persistenceService.loadUserByAuthIdentity(data.user.id, normalizedEmail);
        const viewer =
          getState().users.find((user) => user.authUserId === data.user.id || user.email.toLowerCase() === normalizedEmail) ??
          (persistedViewer ? ensureViewerInState(persistedViewer) :
          createViewer({
            authUserId: data.user.id,
            email: normalizedEmail,
            name: metadata.full_name || normalizedEmail.split("@")[0],
            role: normalizeRole(metadata.role),
            licenseNumber: metadata.license_number,
          }));

        viewer.authUserId = data.user.id;
        viewer.lastLogin = new Date().toISOString();
        viewer.role = normalizeRole(metadata.role ?? viewer.role);
        if (metadata.full_name) viewer.name = metadata.full_name;
        if (metadata.license_number) viewer.licenseNumber = metadata.license_number;
        await persistenceService.persistUser(viewer);
        return await buildSession(viewer, "supabase");
      }

      if (localViewer && isBuiltInDemoAccount(normalizedEmail) && (await isLocalPassword(normalizedEmail, password))) {
        localViewer.lastLogin = new Date().toISOString();
        await persistenceService.persistUser(localViewer);
        return await buildSession(localViewer, "demo");
      }

      throw new AuthError(401, "The email or password looks incorrect. Please try again.");
    }

    const passwordIsRight = await isLocalPassword(normalizedEmail, password);
    if (!localViewer || !passwordIsRight) {
      throw new AuthError(401, "The email or password looks incorrect. Please try again.");
    }

    localViewer.lastLogin = new Date().toISOString();
    await persistenceService.persistUser(localViewer);
    return await buildSession(localViewer, "demo");
  },

  forgetPassword(email: string) {
    localPasswords.delete(normalizeEmail(email));
    for (const [token, record] of passwordResetTokens) if (record.email === normalizeEmail(email)) passwordResetTokens.delete(token);
  },

  /** The password belongs to the person, so it follows them to a new email address. */
  moveLocalPassword(oldEmail: string, newEmail: string) {
    const saved = localPasswords.get(normalizeEmail(oldEmail));
    if (!saved) return;
    localPasswords.delete(normalizeEmail(oldEmail));
    localPasswords.set(normalizeEmail(newEmail), saved);
  },

  async signup(input: SignupInput) {
    const name = input.name.trim();
    const email = normalizeEmail(input.email);
    const password = input.password.trim();
    const role = normalizeRole(input.role);
    const licenseNumber = input.licenseNumber?.trim() || undefined;

    if (!name || !email || !password) {
      throw new AuthError(400, "Please enter your name, email, and password.");
    }

    if (hasAccount(email)) {
      throw new AuthError(400, "An account with this email already exists.");
    }

    let authUserId = `auth_local_${crypto.randomUUID()}`;
    let mode: "demo" | "supabase" = "demo";

    if (featureFlags.supabaseEnabled && supabaseAdmin) {
      const { data, error } = await supabaseAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: {
          full_name: name,
          role,
          license_number: licenseNumber,
        },
      });

      if (error) {
        if (/already/i.test(error.message)) {
          throw new AuthError(400, "An account with this email already exists.");
        }
        throw new AuthError(400, error.message);
      }

      if (data.user) {
        authUserId = data.user.id;
        mode = "supabase";
      }
    }

    const viewer = createViewer({
      authUserId,
      email,
      name,
      role,
      licenseNumber,
    });
    viewer.lastLogin = new Date().toISOString();
    if (mode === "demo") await setLocalPassword(email, password);
    await persistenceService.persistUser(viewer);

    return await buildSession(viewer, mode);
  },

  async exchangeOAuthAccessToken(input: OAuthExchangeInput) {
    if (!featureFlags.supabaseEnabled || !supabaseAdmin) {
      throw new AuthError(400, "Google sign-in is not available until Supabase is configured.");
    }

    const accessToken = input.accessToken.trim();
    if (!accessToken) {
      throw new AuthError(400, "Google sign-in did not return an access token.");
    }

    const { data, error } = await supabaseAdmin.auth.getUser(accessToken);
    if (error || !data.user) {
      throw new AuthError(400, "CareCircle could not verify that Google sign-in. Please try again.");
    }

    const normalizedEmail = normalizeEmail(data.user.email ?? "");
    if (!normalizedEmail) {
      throw new AuthError(400, "Google did not return a usable email address.");
    }

    const metadata = (data.user.user_metadata ?? {}) as {
      full_name?: string;
      name?: string;
      role?: string;
      license_number?: string;
    };

    const persistedViewer = await persistenceService.loadUserByAuthIdentity(data.user.id, normalizedEmail);
    const inMemoryViewer = getState().users.find(
      (user) => user.authUserId === data.user.id || user.email.toLowerCase() === normalizedEmail,
    );

    if (!inMemoryViewer && !persistedViewer && !input.role) {
      throw new AuthError(400, "This Google account is new to CareCircle. Start from Create account so we can choose the right role.");
    }

    const viewer =
      inMemoryViewer ??
      (persistedViewer ? ensureViewerInState(persistedViewer) :
      createViewer({
        authUserId: data.user.id,
        email: normalizedEmail,
        name: input.name?.trim() || metadata.full_name || metadata.name || normalizedEmail.split("@")[0],
        role: normalizeRole(input.role ?? metadata.role),
        licenseNumber: input.licenseNumber?.trim() || metadata.license_number,
      }));

    viewer.authUserId = data.user.id;
    viewer.lastLogin = new Date().toISOString();
    viewer.name = input.name?.trim() || metadata.full_name || metadata.name || viewer.name;
    viewer.role = persistedViewer?.role ?? viewer.role ?? normalizeRole(input.role ?? metadata.role);
    if (!persistedViewer?.role && input.role) {
      viewer.role = normalizeRole(input.role);
    }
    viewer.licenseNumber = input.licenseNumber?.trim() || viewer.licenseNumber || metadata.license_number;

    await persistenceService.persistUser(viewer);
    return await buildSession(viewer, "supabase");
  },

  async requestPasswordReset({ email }: PasswordResetRequest) {
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail) {
      throw new AuthError(400, "Please enter the email address for your account.");
    }

    // The same answer either way, so nobody can use this page to find out who has an account.
    const answer = { message: "If that email has an account, a reset link is on its way." };
    const viewer =
      getState().users.find((user) => user.email.toLowerCase() === normalizedEmail) ??
      (await persistenceService.loadUserByAuthIdentity(null, normalizedEmail));
    if (!viewer) return answer;

    const token = nextId("reset");
    passwordResetTokens.set(token, {
      email: normalizedEmail,
      authUserId: viewer.authUserId,
      expiresAt: Date.now() + passwordResetLifetimeMs,
    });

    const resetLink = getPasswordResetLink(token);
    // Not waited for: a slower answer would also give away that the account exists.
    void emailService.send(
      normalizedEmail,
      "Reset your CareCircle password",
      `
        <p style="font-family: Arial, sans-serif; line-height: 1.6;">
          We received a request to reset your CareCircle password.
        </p>
        <p style="font-family: Arial, sans-serif; line-height: 1.6;">
          <a href="${resetLink}">Reset your password</a>
        </p>
        <p style="font-family: Arial, sans-serif; line-height: 1.6; color: #64748b;">
          If you did not ask for this, you can safely ignore this email.
        </p>
      `,
    ).catch((error) => console.error("Reset email was not sent:", error instanceof Error ? error.message : "unknown error"));

    return answer;
  },

  async confirmPasswordReset(token: string, password: string) {
    const record = passwordResetTokens.get(token);
    if (!record) {
      throw new AuthError(400, "That reset link is no longer valid.");
    }

    if (record.expiresAt < Date.now()) {
      passwordResetTokens.delete(token);
      throw new AuthError(400, "That reset link has expired. Please request a new one.");
    }

    if (!password.trim()) {
      throw new AuthError(400, "Please enter a new password.");
    }

    const normalizedEmail = normalizeEmail(record.email);
    if (supabaseAdmin && record.authUserId && !isBuiltInDemoAccount(normalizedEmail)) {
      const { error } = await supabaseAdmin.auth.admin.updateUserById(record.authUserId, { password: password.trim() });
      if (error) {
        console.error("Password was not changed:", error.message);
        throw new AuthError(400, "We could not change your password. Please try a different one, or ask for a new link.");
      }
    } else {
      await setLocalPassword(normalizedEmail, password.trim());
    }

    passwordResetTokens.delete(token);
    return { message: "Password updated. You can sign in again now." };
  },

  /** Checks the sign-in token. It says who is asking, not what they may open. */
  async identify(token?: string | null): Promise<Identity | null> {
    if (!token) return null;

    let payload: TokenPayload;
    try {
      payload = jwt.verify(token, env.jwtSecret) as TokenPayload;
    } catch {
      return identifySupabaseToken(token);
    }
    const identity: Identity = {
      viewerId: payload.viewerId,
      mode: payload.mode === "supabase" ? "supabase" : "demo",
      token,
      expiresAt: payload.expiresAt,
    };
    return (await this.loadViewer(identity)) ? identity : null;
  },

  async loadViewer({ viewerId, mode }: Pick<Identity, "viewerId" | "mode">): Promise<UserRecord | null> {
    const viewer =
      mode === "supabase"
        ? await persistenceService.loadUserById(viewerId)
        : getState().users.find((user) => user.id === viewerId);
    // A deleted account keeps an empty row, so an old sign-in must not open it again.
    return viewer && !viewer.email.endsWith("@deleted.invalid") ? viewer : null;
  },

  async openSession(identity: Identity, requestedPatientId?: string | null): Promise<AuthSession> {
    if (requestedPatientId) return describeSession(identity, await openPatient(identity, requestedPatientId));
    const viewer = (await this.loadViewer(identity))!;
    return describeSession(identity, await openOrCreateRecord(identity, viewer));
  },
};
