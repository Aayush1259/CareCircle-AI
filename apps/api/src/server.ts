import cors, { type CorsOptions } from "cors";
import express from "express";
import multer from "multer";
import type {
  AppointmentRecord,
  CareJournalRecord,
  DocumentRecord,
  FamilyMessageRecord,
  FamilyMemberRecord,
  FeedbackSubject,
  HealthVitalsRecord,
  MedicationLogRecord,
  MedicationRecord,
  PatientAccessRecord,
  PatientPermissionSet,
  TaskRecord,
  ActivityReactionRecord,
  AuthSession,
  PatientRecord,
} from "@carecircle/shared";
import {
  buildPatientAccessRecord,
  derivePatientAccessLevel,
  hasCapability,
  isDemoAccount,
  normalizePatientAccessRole,
  normalizePatientPermissions,
} from "@carecircle/shared";
import { env, featureFlags } from "./env";
import {
  addAuditLog,
  addActivity,
  addFamilyMessage,
  addFeedbackRecord,
  addPendingEmailUpdate,
  buildFamilyRoster,
  getBootstrapPayload,
  getDashboardSummary,
  getPendingEmailUpdateByToken,
  getPatient,
  getState,
  getViewer,
  getViewerAccess,
  nextId,
  runWithRequestScope,
  getWorkspace,
  updateFamilyMessage,
  visiblePatient,
} from "./store";
import { deleteAccount } from "./services/account";
import { aiService } from "./services/ai";
import { AiConsentError, emergencyReply, runWithAiConsent } from "./services/guardrails";
import { AiUnavailableError, limits, takeSlot } from "./services/limits";
import { PatientAccessError } from "./services/accessError";
import { AuthError, authService, buildDefaultSettings } from "./services/auth";
import { documentService, realFileType } from "./services/documents";
import { emailService, escapeHtml } from "./services/email";
import { exportService } from "./services/export";
import {
  acceptInvite,
  canAddPatient,
  createWorkspace,
  findEmergencyShare,
  listPatients,
  openPatient,
  type Identity,
} from "./services/patients";
import { persistenceService } from "./services/persistence";
import { registerCronJobs } from "./services/cron";
import { supabaseAdmin } from "./services/supabase";

const asyncHandler =
  <T extends express.RequestHandler>(handler: T): express.RequestHandler =>
  (request, response, next) =>
    Promise.resolve(handler(request, response, next)).catch(next);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

let cronRegistered = false;
const publicApiPaths = new Set([
  "/api/health",
  "/api/config",
  "/api/auth/signup",
  "/api/auth/login",
  "/api/auth/oauth/exchange",
  "/api/auth/session",
  "/api/auth/password-reset/request",
  "/api/auth/password-reset/confirm",
]);

const trimmedText = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const phonePattern = /^(\+1\s?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}$/;

const hasText = (value: unknown) => trimmedText(value).length > 0;

const optionalText = (value: unknown) => trimmedText(value);

const optionalStringArray = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean)
    : [];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const optionalNumber = (value: unknown) => {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }

  const nextValue = trimmedText(value);
  if (!nextValue) return undefined;

  const parsed = Number(nextValue);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/** What this person may see of the open record. Every list and AI request uses it, so role rules live in one place. */
const visibleData = () => getBootstrapPayload().data;

const viewerPatient = () => visiblePatient(getPatient(), getViewerAccess());

const normalizeInviteRole = (value?: string): PatientAccessRecord["accessRole"] => {
  const normalized = normalizePatientAccessRole(value);
  if (normalized === "primary_caregiver") return "secondary_caregiver";
  if (normalized === "emergency_contact") return "family_member";
  return normalized;
};

const inviteAccessLevel = (role: PatientAccessRecord["accessRole"]): PatientAccessRecord["accessLevel"] => {
  if (role === "doctor") return "clinical_access";
  return role === "secondary_caregiver" || role === "nurse" ? "can_log" : "can_coordinate";
};

const sendInviteEmail = (invite: PatientAccessRecord) => {
  const link = `${env.frontendUrl.replace(/\/+$/, "")}/invite/${encodeURIComponent(invite.inviteToken)}`;
  // The name of the patient stays out of the email, which could reach the wrong inbox.
  return emailService.send(
    invite.email,
    "You have been invited to CareCircle AI",
    `<p>You have been invited to join a care team on CareCircle.</p><p><a href="${link}">Accept the invite</a>. It works for 7 days and only with this email address.</p>`,
  );
};

const createInvite = async (input: { email: string; name?: string; role?: string }) => {
  const accessRole = normalizeInviteRole(input.role);
  const accessLevel = inviteAccessLevel(accessRole);
  const invite = buildPatientAccessRecord({
    id: nextId("access"),
    patientId: getPatient().id,
    userId: undefined,
    email: input.email,
    name: trimmedText(input.name) || input.email.split("@")[0],
    accessRole,
    accessLevel,
    permissions: normalizePatientPermissions(accessRole, accessLevel),
    invitedBy: getViewer().id,
    joinStatus: "pending",
    inviteToken: nextId("invite"),
    createdAt: new Date().toISOString(),
  });
  getState().patientAccess.unshift(invite);
  await persistenceService.persistPatientAccess(invite);
  await sendInviteEmail(invite);
  return invite;
};

const applyRolePermissionConstraints = (
  accessRole: PatientAccessRecord["accessRole"],
  permissions: PatientPermissionSet,
): PatientPermissionSet => {
  const nextPermissions = { ...permissions };

  if (!nextPermissions.canViewMedications) {
    nextPermissions.canManageMedications = false;
    nextPermissions.canLogMedications = false;
  }
  if (!nextPermissions.canViewJournal) {
    nextPermissions.canLogJournal = false;
  }
  if (!nextPermissions.canViewDocuments) {
    nextPermissions.canUploadDocuments = false;
  }
  if (!nextPermissions.canViewAppointments) {
    nextPermissions.canManageAppointments = false;
  }
  if (!nextPermissions.canViewVitals) {
    nextPermissions.canViewVitalsRaw = false;
    nextPermissions.canLogVitals = false;
  }
  if (!nextPermissions.canViewTasks) {
    nextPermissions.canManageTasks = false;
    nextPermissions.canCompleteTasks = false;
  }
  if (!nextPermissions.canViewEmergency) {
    nextPermissions.canShareEmergency = false;
  }
  if (!nextPermissions.canViewFamily) {
    nextPermissions.canManageFamily = false;
  }

  if (accessRole === "doctor") {
    return {
      ...nextPermissions,
      canManageMedications: false,
      canLogMedications: false,
      canLogJournal: false,
      canUploadDocuments: false,
      canManageAppointments: false,
      canViewFamily: false,
      canManageFamily: false,
      canViewTasks: false,
      canManageTasks: false,
      canCompleteTasks: false,
      canShareEmergency: false,
      canEditPatient: false,
      canExportData: false,
      canAcceptInvites: false,
      canViewInsurance: false,
      canViewAuditLog: false,
    };
  }

  if (accessRole === "nurse") {
    return {
      ...nextPermissions,
      canManageMedications: false,
      canManageFamily: false,
      canEditPatient: false,
      canExportData: false,
      canAcceptInvites: false,
      canViewInsurance: false,
      canViewAuditLog: false,
      canAddClinicalNotes: false,
    };
  }

  if (accessRole === "secondary_caregiver") {
    return {
      ...nextPermissions,
      canManageFamily: false,
      canEditPatient: false,
      canExportData: false,
      canAcceptInvites: false,
      canViewAuditLog: false,
      canAddClinicalNotes: false,
    };
  }

  if (accessRole === "family_member" || accessRole === "family") {
    return {
      ...nextPermissions,
      canManageMedications: false,
      canViewDocuments: false,
      canUploadDocuments: false,
      canManageAppointments: false,
      canManageFamily: false,
      canViewEmergency: false,
      canShareEmergency: false,
      canEditPatient: false,
      canExportData: false,
      canAddClinicalNotes: false,
      canAcceptInvites: false,
      canViewInsurance: false,
      canViewAiInsights: false,
      canViewAuditLog: false,
    };
  }

  return nextPermissions;
};

const mergeAccessPermissions = (
  record: PatientAccessRecord,
  nextPermissions: Partial<PatientPermissionSet>,
) => {
  const mergedPermissions = normalizePatientPermissions(record.accessRole, record.accessLevel, {
    ...record.permissions,
    ...nextPermissions,
  });
  const constrainedPermissions = applyRolePermissionConstraints(record.accessRole, mergedPermissions);
  const nextAccessLevel = derivePatientAccessLevel(record.accessRole, constrainedPermissions);
  const normalizedRecord = buildPatientAccessRecord({
    ...record,
    accessLevel: nextAccessLevel,
    permissions: constrainedPermissions,
    updatedAt: new Date().toISOString(),
  });
  Object.assign(record, normalizedRecord);
  return record;
};

const sendValidationError = (response: express.Response, message: string) => {
  response.status(400).json({ message });
};

const sendForbidden = (response: express.Response, message: string) => {
  response.status(403).json({ message });
};

const getRequestedPatientId = (request: express.Request) => {
  const header = request.headers["x-carecircle-patient-id"];
  return trimmedText(Array.isArray(header) ? header[0] : header);
};

const recordAudit = (input: {
  action:
    | "auth_signup"
    | "auth_login"
    | "auth_logout"
    | "invite_sent"
    | "invite_accepted"
    | "invite_resend"
    | "invite_cancel"
    | "permissions_updated"
    | "access_status_updated"
    | "profile_updated"
    | "patient_updated"
    | "patient_added"
    | "patient_opened"
    | "notification_updated"
    | "display_updated"
    | "feedback_submitted"
    | "export_csv"
    | "export_documents_zip"
    | "emergency_share_link"
    | "emergency_share_email"
    | "document_uploaded"
    | "document_accessed"
    | "document_reprocessed"
    | "document_deleted"
    | "access_denied";
  resourceType: string;
  detail: string;
  outcome?: "allowed" | "blocked";
  resourceId?: string;
  metadata?: Record<string, string | number | boolean>;
}) => {
  const viewer = getViewer();
  const record = {
    id: nextId("audit"),
    patientId: getPatient().id,
    userId: viewer.id,
    userName: viewer.name,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    outcome: input.outcome ?? "allowed",
    detail: input.detail,
    createdAt: new Date().toISOString(),
    metadata: input.metadata,
  };
  addAuditLog(record);
  void persistenceService.persistAuditLog(record).catch((error) => console.warn("Unable to persist audit log:", error));
};

/** Sign-in happens before a record is open, so open the person's own one to write the log entry. */
const recordSignIn = async (session: AuthSession, input: Parameters<typeof recordAudit>[0]) => {
  const identity: Identity = { viewerId: session.viewer.id, mode: session.mode, token: session.token, expiresAt: session.expiresAt };
  const snapshot = await openPatient(identity, session.patient.id);
  runWithRequestScope({ snapshot, viewerId: session.viewer.id, patientId: session.patient.id }, () => recordAudit(input));
};

/** Tells the patient's family that somebody without access tried to open the record. */
const recordRefusedPatient = async (identity: Identity, patientId: string) => {
  if (!takeSlot(`refused:${identity.viewerId}`, 20, 60 * 60 * 1000)) return;
  const viewer = await authService.loadViewer(identity);
  const record = {
    id: nextId("audit"),
    patientId,
    userId: identity.viewerId,
    userName: viewer?.name ?? "Unknown account",
    action: "access_denied" as const,
    resourceType: "patient",
    resourceId: patientId,
    outcome: "blocked" as const,
    detail: "Tried to open this record without access.",
    createdAt: new Date().toISOString(),
  };
  if (identity.mode === "demo") getWorkspace(patientId)?.securityAuditLogs.unshift(record);
  else await persistenceService.persistAuditLog(record);
};

const recordActivity = (input: Parameters<typeof addActivity>[0]) => {
  const event = addActivity(input);
  void persistenceService.persistActivityEvent(event).catch((error) =>
    console.warn("Unable to persist activity event:", error),
  );
  return event;
};

/** The browser's time zone, or none if it is missing or not a real one. */
const readTimeZone = (request: express.Request) => {
  const value = request.get("x-carecircle-timezone");
  try {
    return value ? new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone : undefined;
  } catch {
    return undefined;
  }
};

const buildAppConfig = () => ({
  googleAuthEnabled: featureFlags.supabaseEnabled && env.googleAuthEnabled,
});

const requireCapability = (
  response: express.Response,
  capability:
    | "view_dashboard"
    | "view_medications"
    | "manage_medications"
    | "log_medications"
    | "view_journal"
    | "log_journal"
    | "view_documents"
    | "upload_documents"
    | "view_appointments"
    | "manage_appointments"
    | "view_vitals"
    | "log_vitals"
    | "view_family"
    | "manage_family"
    | "view_tasks"
    | "manage_tasks"
    | "complete_tasks"
    | "view_emergency"
    | "share_emergency"
    | "edit_patient"
    | "export_data"
    | "add_clinical_notes"
    | "accept_invites"
    | "view_insurance"
    | "view_ai_insights"
    | "view_audit_log",
  message: string,
) => {
  const access = getViewerAccess();
  if (!hasCapability(access, capability)) {
    recordAudit({
      action: "access_denied",
      resourceType: "capability",
      resourceId: capability,
      detail: message,
      outcome: "blocked",
      metadata: { capability },
    });
    sendForbidden(response, message);
    return false;
  }

  return true;
};

const sanitizeFileName = (value: string) => value.replace(/[^a-zA-Z0-9._-]+/g, "-");

const createPublicUploadUrl = async (file?: Express.Multer.File) => {
  if (!file) return "/demo/uploaded-document";
  if (!supabaseAdmin) return `/uploads/${Date.now()}-${sanitizeFileName(file.originalname)}`;

  const filePath = `uploads/${getViewer().id}/${Date.now()}-${sanitizeFileName(file.originalname)}`;
  await supabaseAdmin.storage.from(env.storageBucket).upload(filePath, file.buffer, {
    upsert: true,
    contentType: file.mimetype,
  });
  const { data } = supabaseAdmin.storage.from(env.storageBucket).getPublicUrl(filePath);
  return data.publicUrl;
};

const createSecureDocumentReference = async (
  file?: Express.Multer.File,
): Promise<{ fileUrl: string; storagePath?: string }> => {
  if (!file) {
    return { fileUrl: "/demo/uploaded-document" };
  }

  if (!supabaseAdmin) {
    return { fileUrl: `/uploads/${Date.now()}-${sanitizeFileName(file.originalname)}` };
  }

  const filePath = `documents/${getPatient().id}/${getViewer().id}/${Date.now()}-${sanitizeFileName(file.originalname)}`;
  await supabaseAdmin.storage.from(env.storageBucket).upload(filePath, file.buffer, {
    upsert: true,
    contentType: file.mimetype,
  });

  return { fileUrl: "", storagePath: filePath };
};

const createSignedDocumentUrl = async (storagePath: string, downloadName?: string) => {
  if (!supabaseAdmin) return null;

  const { data, error } = await supabaseAdmin.storage.from(env.storageBucket).createSignedUrl(storagePath, 60 * 60, {
    download: downloadName || undefined,
  });

  if (error) {
    throw new Error(`Unable to create a signed document URL for ${storagePath}: ${error.message}`);
  }

  return data.signedUrl;
};

const createQueuedDocumentSummary = () => ({
  summary: "CareCircle is processing this document in the background.",
  actionItems: [],
  importantDates: [],
  medicalTerms: [],
  doctorQuestions: [],
  documentType: "Document",
  severityFlag: "normal" as const,
});

const createLowConfidenceDocumentSummary = () => ({
  summary:
    "CareCircle could not read enough clear medical text from this file to create a reliable summary. You can still open the original document.",
  actionItems: ["Review the original file directly and share it with the care team if it seems important."],
  importantDates: [],
  medicalTerms: [],
  doctorQuestions: [],
  documentType: "Unreadable document",
  severityFlag: "normal" as const,
});

const hasMeaningfulDocumentText = (text?: string | null) =>
  Boolean(text && text.replace(/\s+/g, " ").trim().length >= 80);

const updateDocumentRecord = (documentId: string, updates: Partial<DocumentRecord>) => {
  const document = getState().documents.find((item) => item.id === documentId);
  if (!document) return null;
  Object.assign(document, updates);
  return document;
};

const processDocumentInBackground = (documentId: string, file?: Express.Multer.File) => {
  setTimeout(() => {
    void (async () => {
      const queuedDocument = updateDocumentRecord(documentId, {
        processingStatus: "processing",
        processingError: undefined,
      });
      if (!queuedDocument) return;
      await persistenceService.persistDocument(queuedDocument);

      try {
        const extractedText = await documentService.extractText(file);
        if (!hasMeaningfulDocumentText(extractedText)) {
          const lowConfidenceDocument = updateDocumentRecord(documentId, {
            aiSummary: createLowConfidenceDocumentSummary(),
            aiActionItems: createLowConfidenceDocumentSummary().actionItems,
            isProcessed: true,
            processingStatus: "ready",
            processingError: undefined,
            extractedText,
            isLowConfidence: true,
          });
          if (lowConfidenceDocument) {
            await persistenceService.persistDocument(lowConfidenceDocument);
          }
          return;
        }

        const analysis = await aiService.decodeDocument(extractedText, getPatient());
        const processedDocument = updateDocumentRecord(documentId, {
          aiSummary: {
            summary: analysis.summary,
            actionItems: analysis.action_items,
            importantDates: analysis.important_dates,
            medicalTerms: analysis.medical_terms,
            doctorQuestions: analysis.doctor_questions,
            documentType: analysis.document_type,
            severityFlag: (["normal", "review_needed", "urgent"] as const).find((flag) => flag === analysis.severity_flag) ?? "review_needed",
          },
          aiActionItems: analysis.action_items,
          isProcessed: true,
          processingStatus: "ready",
          processingError: undefined,
          extractedText,
          isLowConfidence: false,
        });

        if (processedDocument) {
          await persistenceService.persistDocument(processedDocument);
        }
      } catch (error) {
        const failedDocument = updateDocumentRecord(documentId, {
          processingStatus: "failed",
          processingError: error instanceof Error ? error.message : "Document processing failed.",
        });
        if (failedDocument) {
          await persistenceService.persistDocument(failedDocument);
        }
      }
    })();
  }, 0);
};

const buildStoredDocumentFile = async (document: DocumentRecord): Promise<Express.Multer.File | undefined> => {
  if (!document.storagePath || !supabaseAdmin) return undefined;

  const { data, error } = await supabaseAdmin.storage.from(env.storageBucket).download(document.storagePath);
  if (error) {
    throw new Error(`Unable to download ${document.fileName} for reprocessing: ${error.message}`);
  }

  const arrayBuffer = await data.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const lowerName = document.fileName.toLowerCase();
  const mimetype =
    lowerName.endsWith(".pdf")
      ? "application/pdf"
      : lowerName.endsWith(".png")
        ? "image/png"
        : lowerName.endsWith(".jpg") || lowerName.endsWith(".jpeg")
          ? "image/jpeg"
          : document.fileType === "PDF"
            ? "application/pdf"
            : "image/png";

  return {
    fieldname: "file",
    originalname: document.fileName,
    encoding: "7bit",
    mimetype,
    size: buffer.length,
    buffer,
    stream: undefined as never,
    destination: "",
    filename: document.fileName,
    path: document.storagePath,
  };
};

const getBearerToken = (request: express.Request) => {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice(7);
};

const normalizeOrigin = (origin?: string) => {
  if (!origin) return "";
  try {
    return new URL(origin).origin;
  } catch {
    return origin.replace(/\/+$/, "");
  }
};

const isLoopbackOrigin = (origin: string) => {
  try {
    const url = new URL(origin);
    return ["localhost", "127.0.0.1"].includes(url.hostname);
  } catch {
    return false;
  }
};

const isAllowedOrigin = (origin?: string) => {
  const normalizedOrigin = normalizeOrigin(origin);
  if (!normalizedOrigin) return true;
  if (env.frontendOrigins.includes(normalizedOrigin)) return true;
  return isLoopbackOrigin(normalizedOrigin) && env.frontendOrigins.some((item) => isLoopbackOrigin(item));
};

export const createServer = () => {
  const app = express();
  const state = getState();

  if (!cronRegistered) {
    registerCronJobs();
    cronRegistered = true;
  }

  const corsOptions: CorsOptions = {
    origin(origin, callback) {
      if (isAllowedOrigin(origin)) {
        callback(null, true);
        return;
      }
      console.warn(`Blocked CORS origin: ${origin ?? "unknown"}`);
      callback(null, false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-CareCircle-Patient-Id", "X-CareCircle-Timezone", "X-AI-Consent"],
    optionsSuccessStatus: 204,
  };

  app.disable("x-powered-by");
  // One proxy (Render) sits in front. Trusting more would let visitors fake their address and dodge the limits.
  app.set("trust proxy", 1);
  app.use((_request, response, next) => {
    response.set({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
      "Strict-Transport-Security": "max-age=31536000",
    });
    next();
  });
  app.use(cors(corsOptions));
  app.options("*", cors(corsOptions));
  // Files go through the upload routes, so everything else is short text.
  app.use(express.json({ limit: "256kb" }));

  app.get("/api/health", asyncHandler(async (_request, response) => {
    let db: "demo" | "connected" | "error" = featureFlags.supabaseEnabled ? "connected" : "demo";

    if (supabaseAdmin) {
      const { error } = await supabaseAdmin.from("users").select("id", { head: true, count: "exact" }).limit(1);
      if (error) db = "error";
    }

    response.status(db === "error" ? 503 : 200).json({
      ok: db !== "error",
      status: db === "error" ? "degraded" : "ok",
      service: "carecircle-api",
      timestamp: new Date().toISOString(),
      db,
      features: featureFlags,
    });
  }));

  const authWindowMs = 15 * 60 * 1000;
  app.use("/api/auth", (request, response, next) => {
    if (request.method !== "POST" || request.path === "/logout") {
      next();
      return;
    }
    if (!takeSlot(`auth:${request.ip}`, limits.authPerQuarterHour, authWindowMs)) {
      response.status(429).json({ message: "Too many attempts. Please wait 15 minutes and try again." });
      return;
    }
    next();
  });

  app.post(
    "/api/auth/signup",
    asyncHandler(async (request, response) => {
      const name = trimmedText(request.body?.name);
      const email = trimmedText(request.body?.email);
      const password = trimmedText(request.body?.password);
      const role = trimmedText(request.body?.role);
      const licenseNumber = optionalText(request.body?.licenseNumber) || undefined;

      if (!hasText(name) || !hasText(email) || !hasText(password)) {
        sendValidationError(response, "Please enter your name, email, and password.");
        return;
      }

      const session = await authService.signup({
        name,
        email,
        password,
        role: role === "family_member" || role === "doctor" || role === "admin" ? role : "caregiver",
        licenseNumber,
      });
      await recordSignIn(session, {
        action: "auth_signup",
        resourceType: "account",
        detail: `Created ${role} account for ${email}.`,
      });
      response.status(201).json({ session });
    }),
  );

  app.post(
    "/api/auth/login",
    asyncHandler(async (request, response) => {
      const email = trimmedText(request.body?.email);
      const password = trimmedText(request.body?.password);

      if (!hasText(email) || !hasText(password)) {
        sendValidationError(response, "Please enter your email and password.");
        return;
      }

      const session = await authService.login(email, password);
      await recordSignIn(session, {
        action: "auth_login",
        resourceType: "session",
        detail: `Signed in as ${session.viewer.email}.`,
      });
      response.status(201).json({ session });
    }),
  );

  app.post(
    "/api/auth/oauth/exchange",
    asyncHandler(async (request, response) => {
      const accessToken = trimmedText(request.body?.accessToken);
      const role = trimmedText(request.body?.role);
      const name = trimmedText(request.body?.name);
      const licenseNumber = optionalText(request.body?.licenseNumber) || undefined;

      if (!hasText(accessToken)) {
        sendValidationError(response, "Google sign-in did not include an access token.");
        return;
      }

      const session = await authService.exchangeOAuthAccessToken({
        accessToken,
        role:
          role === "family_member" ||
          role === "doctor" ||
          role === "admin" ||
          role === "caregiver" ||
          role === "primary_caregiver" ||
          role === "secondary_caregiver"
            ? role
            : undefined,
        name: name || undefined,
        licenseNumber,
      });

      await recordSignIn(session, {
        action: "auth_login",
        resourceType: "session",
        detail: `Signed in with Google as ${session.viewer.email}.`,
      });
      response.status(201).json({ session });
    }),
  );

  app.post(
    "/api/auth/password-reset/request",
    asyncHandler(async (request, response) => {
      const email = trimmedText(request.body?.email);
      if (!hasText(email)) {
        sendValidationError(response, "Please enter the email address for your account.");
        return;
      }

      const result = await authService.requestPasswordReset({ email });
      response.json(result);
    }),
  );

  app.post(
    "/api/auth/password-reset/confirm",
    asyncHandler(async (request, response) => {
      const token = trimmedText(request.body?.token);
      const password = trimmedText(request.body?.password);

      if (!hasText(token) || !hasText(password)) {
        sendValidationError(response, "Please provide the reset code and a new password.");
        return;
      }

      const result = await authService.confirmPasswordReset(token, password);
      response.json(result);
    }),
  );

  app.get("/api/auth/session", asyncHandler(async (request, response) => {
    const identity = await authService.identify(getBearerToken(request));
    if (!identity) {
      response.status(401).json({ message: "Please sign in to continue." });
      return;
    }

    response.json({ session: await authService.openSession(identity, getRequestedPatientId(request)) });
  }));

  app.post("/api/auth/logout", asyncHandler(async (request, response) => {
    const identity = await authService.identify(getBearerToken(request)).catch(() => null);
    if (identity) {
      await authService
        .openSession(identity)
        .then((session) =>
          recordSignIn(session, { action: "auth_logout", resourceType: "session", detail: "Signed out of CareCircle." }),
        )
        .catch((error) => console.warn("Unable to record sign-out:", error));
    }
    response.status(204).end();
  }));

  app.use(asyncHandler(async (request, response, next) => {
    if (!request.path.startsWith("/api") || publicApiPaths.has(request.path) || request.path.startsWith("/api/public/")) {
      next();
      return;
    }

    const requestedPatientId = getRequestedPatientId(request);
    const identity = await authService.identify(getBearerToken(request));
    if (!identity) {
      response.status(401).json({ message: "Please sign in to continue." });
      return;
    }
    response.locals.identity = identity;

    // These routes are about the account, not one patient. They check access themselves.
    if (request.path === "/api/patients" || request.path === "/api/settings/account" || /^\/api\/family\/invite\/[^/]+\/accept$/.test(request.path)) {
      next();
      return;
    }

    // Everything below works on one patient, and only if this person has active access right now.
    let snapshot;
    try {
      snapshot = await openPatient(identity, requestedPatientId);
    } catch (error) {
      if (error instanceof PatientAccessError && requestedPatientId) {
        await recordRefusedPatient(identity, requestedPatientId).catch((reason) =>
          console.warn("Unable to record a refused request:", reason),
        );
      }
      throw error;
    }
    if (!requestedPatientId && request.method !== "GET" && (await listPatients(identity)).length > 1) {
      response.status(409).json({ code: "choose_patient", message: "Please choose which patient this is for." });
      return;
    }

    const usesAi =
      request.method === "POST" &&
      /briefing|interactions|analyze|suggest|follow-up|care-chat|documents|^\/api\/(medications|journal)$/.test(request.path);
    // Fixed emergency advice is never held back by limits or settings.
    const chatText = String(request.body?.content ?? request.body?.feeling ?? "");
    const isEmergency = request.path.startsWith("/api/care-chat") && Boolean(emergencyReply(chatText));
    if (usesAi && !isEmergency && !takeSlot(`ai:${identity.viewerId}:${request.ip}`, limits.aiPerUserPerHour, 60 * 60 * 1000)) {
      response.status(429).json({ message: "You have used the AI features a lot in the last hour. Please try again later." });
      return;
    }
    // The browser sends the user's choice. Without one, ask before anything goes to the AI service.
    const aiChoice = request.get("x-ai-consent");
    const savesWithoutAi = /^\/api\/(medications|journal)$/.test(request.path);
    if (usesAi && featureFlags.openAiEnabled && !savesWithoutAi && !isEmergency && aiChoice !== "yes" && aiChoice !== "no") {
      response.status(403).json({ code: "ai_consent", message: "Please choose whether CareCircle may use its AI service." });
      return;
    }
    // An account without saved choices gets the normal ones, so the settings pages always open.
    if (!snapshot.settings.some((item) => item.userId === identity.viewerId)) {
      snapshot.settings.push(buildDefaultSettings({ id: identity.viewerId }));
    }
    runWithAiConsent(aiChoice === "yes", () =>
      runWithRequestScope({ snapshot, viewerId: identity.viewerId, patientId: snapshot.patients[0].id, timeZone: readTimeZone(request) }, next),
    );
  }));

  const sendOpenRecord = async (response: express.Response) => {
    await persistenceService.hydrateDocumentsForPatient(getPatient().id);
    response.json({
      ...getBootstrapPayload(),
      patients: await listPatients(response.locals.identity as Identity),
      appConfig: buildAppConfig(),
    });
  };

  app.get("/api/bootstrap", asyncHandler(async (_request, response) => {
    await sendOpenRecord(response);
  }));

  app.get("/api/patients", asyncHandler(async (_request, response) => {
    response.json({ patients: await listPatients(response.locals.identity as Identity) });
  }));

  app.post("/api/patients", asyncHandler(async (request, response) => {
    const identity = response.locals.identity as Identity;
    const viewer = (await authService.loadViewer(identity))!;
    if (viewer.role === "doctor") {
      sendForbidden(response, "Please ask the family to invite you to their patient's care team.");
      return;
    }

    const name = trimmedText(request.body?.name);
    const dateOfBirth = trimmedText(request.body?.dateOfBirth);
    const today = new Date().toISOString().slice(0, 10);
    const isDate = /^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) && !Number.isNaN(Date.parse(dateOfBirth));
    if (!hasText(name) || name.length > 120 || !isDate || dateOfBirth > today) {
      sendValidationError(response, "Please enter the patient's name and a valid date of birth.");
      return;
    }
    if (!(await canAddPatient(identity))) {
      sendValidationError(response, "You have reached the limit of 10 patients on one account.");
      return;
    }

    const now = new Date().toISOString();
    const patient: PatientRecord = {
      id: nextId("patient"),
      userId: viewer.id,
      name,
      preferredName: trimmedText(request.body?.preferredName) || undefined,
      dateOfBirth,
      primaryDiagnosis: trimmedText(request.body?.primaryDiagnosis) || "Not added yet",
      secondaryConditions: [],
      primaryDoctorName: trimmedText(request.body?.primaryDoctorName),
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
    await createWorkspace(viewer, patient, { accessRole: "primary_caregiver", accessLevel: "full_access" }, identity.mode);
    const snapshot = await openPatient(identity, patient.id);
    runWithRequestScope({ snapshot, viewerId: viewer.id, patientId: patient.id }, () =>
      recordAudit({ action: "patient_added", resourceType: "patient", resourceId: patient.id, detail: "Added a patient." }),
    );
    response.status(201).json({
      patient: { id: patient.id, name: patient.preferredName ?? patient.name, accessRole: "primary_caregiver" },
    });
  }));

  app.post("/api/patients/open", asyncHandler(async (_request, response) => {
    recordAudit({
      action: "patient_opened",
      resourceType: "patient",
      resourceId: getPatient().id,
      detail: "Opened this patient's record.",
    });
    await sendOpenRecord(response);
  }));

  app.get("/api/config", (_request, response) => {
    response.json(buildAppConfig());
  });

  app.get("/api/meta", (_request, response) => {
    response.json({
      featureFlags,
      googleAuthEnabled: buildAppConfig().googleAuthEnabled,
      viewer: getViewer(),
      patient: viewerPatient(),
    });
  });

  app.post(
    "/api/uploads/image",
    upload.single("file"),
    asyncHandler(async (request, response) => {
      if (!request.file) {
        sendValidationError(response, "Please choose an image before uploading.");
        return;
      }

      const imageType = realFileType(request.file.buffer);
      if (!imageType || !["image/jpeg", "image/png", "image/webp"].includes(imageType)) {
        sendValidationError(response, "Please choose a JPEG, PNG, or WebP image.");
        return;
      }
      request.file.mimetype = imageType;

      const fileUrl = await createPublicUploadUrl(request.file);
      response.status(201).json({ fileUrl });
    }),
  );

  app.post(
    "/api/onboarding",
    asyncHandler(async (request, response) => {
      const { account, patient, medication, familyInvite } = request.body as {
        account?: { name: string; email: string; role: "caregiver" | "family_member" | "doctor" };
        patient?: { name: string; dateOfBirth: string; conditions: string[]; doctorName: string; doctorPhone: string };
        medication?: Partial<MedicationRecord>;
        familyInvite?: { name?: string; email: string; role?: string };
      };
      if (!requireCapability(response, "edit_patient", "Only the primary caregiver can set up this record.")) return;

      // The email and role stay as they are. Changing the email needs a confirmation link, because invites depend on it.
      if (hasText(account?.name)) {
        const viewer = getViewer();
        viewer.name = trimmedText(account?.name);
        await persistenceService.persistUser(viewer);
      }

      if (patient?.name && patient.dateOfBirth) {
        const activePatient = getPatient();
        activePatient.name = patient.name;
        activePatient.dateOfBirth = patient.dateOfBirth;
        activePatient.primaryDiagnosis = patient.conditions?.[0] ?? activePatient.primaryDiagnosis;
        activePatient.secondaryConditions = patient.conditions?.slice(1) ?? activePatient.secondaryConditions;
        activePatient.primaryDoctorName = patient.doctorName || activePatient.primaryDoctorName;
        activePatient.primaryDoctorPhone = patient.doctorPhone || activePatient.primaryDoctorPhone;
        activePatient.updatedAt = new Date().toISOString();
        await persistenceService.persistPatient(activePatient);
      }

      if (medication?.name && medication.doseAmount && medication.timesOfDay) {
        const added: MedicationRecord = {
          id: nextId("medication"),
          patientId: getPatient().id,
          name: medication.name,
          brandName: medication.brandName,
          genericName: medication.genericName,
          doseAmount: medication.doseAmount,
          doseUnit: medication.doseUnit ?? "mg",
          frequency: medication.frequency ?? "once",
          timesOfDay: medication.timesOfDay,
          startDate: medication.startDate ?? new Date().toISOString().slice(0, 10),
          endDate: medication.endDate ?? null,
          prescribingDoctor: medication.prescribingDoctor ?? getPatient().primaryDoctorName,
          purpose: medication.purpose ?? "Added during onboarding.",
          instructions: medication.instructions ?? "",
          pillColor: medication.pillColor ?? "white",
          pillShape: medication.pillShape ?? "round",
          refillDate: medication.refillDate ?? new Date().toISOString().slice(0, 10),
          pharmacyName: medication.pharmacyName ?? "Pharmacy pending",
          pharmacyPhone: medication.pharmacyPhone ?? "",
          isActive: true,
          createdAt: new Date().toISOString(),
        };
        state.medications.unshift(added);
        await persistenceService.persistMedication(added);
      }

      if (familyInvite && emailPattern.test(trimmedText(familyInvite.email))) {
        await createInvite({ ...familyInvite, email: trimmedText(familyInvite.email) });
      }

      response.status(201).json(getBootstrapPayload());
    }),
  );

  app.get("/api/dashboard", (_request, response) => {
    response.json(getDashboardSummary());
  });

  app.post(
    "/api/dashboard/briefing",
    asyncHandler(async (_request, response) => {
      const data = visibleData();
      const briefing = await aiService.dailyBriefing(
        getPatient(),
        data.medications,
        data.appointments,
        data.careJournal.slice(0, 5),
        data.tasks,
      );
      response.json({ briefing });
    }),
  );

  app.get("/api/medications", (_request, response) => {
    if (!requireCapability(response, "view_medications", "You do not have access to this medication list.")) return;
    const { medications, medicationLogs } = visibleData();
    response.json({ medications, logs: medicationLogs });
  });

  app.post(
    "/api/medications",
    asyncHandler(async (request, response) => {
      if (!requireCapability(response, "manage_medications", "You do not have permission to add medications for this patient.")) return;
      const body = request.body as Partial<MedicationRecord>;
      const name = trimmedText(body.name);
      const doseAmount = trimmedText(body.doseAmount);

      if (!hasText(name) || !hasText(doseAmount)) {
        sendValidationError(response, "Please enter a medication name and dose before saving.");
        return;
      }

      const medication: MedicationRecord = {
        id: nextId("medication"),
        patientId: getPatient().id,
        name,
        brandName: optionalText(body.brandName) || undefined,
        genericName: optionalText(body.genericName) || undefined,
        doseAmount,
        doseUnit: optionalText(body.doseUnit) || "mg",
        frequency: body.frequency ?? "once",
        timesOfDay: body.timesOfDay?.length ? body.timesOfDay : ["morning"],
        startDate: optionalText(body.startDate) || new Date().toISOString().slice(0, 10),
        endDate: optionalText(body.endDate) || null,
        prescribingDoctor: optionalText(body.prescribingDoctor) || getPatient().primaryDoctorName,
        purpose: optionalText(body.purpose),
        instructions: optionalText(body.instructions),
        pillColor: optionalText(body.pillColor) || "white",
        pillShape: optionalText(body.pillShape) || "round",
        refillDate: optionalText(body.refillDate) || new Date().toISOString().slice(0, 10),
        pharmacyName: optionalText(body.pharmacyName),
        pharmacyPhone: optionalText(body.pharmacyPhone),
        isActive: body.isActive ?? true,
        createdAt: new Date().toISOString(),
      };
      state.medications.unshift(medication);
      await persistenceService.persistMedication(medication);
      recordActivity({
        userId: getViewer().id,
        type: "medication_logged",
        actorName: "You",
        description: `added ${medication.name}`,
      });
      recordAudit({
        action: "profile_updated",
        resourceType: "medication",
        resourceId: medication.id,
        detail: `Added medication ${medication.name}`,
      });
      const interactions = await aiService
        .interactionCheck(state.medications.filter((item) => item.isActive))
        .catch(() => null);
      response.status(201).json({ medication, interactions });
    }),
  );

  app.patch("/api/medications/:id", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_medications", "You do not have permission to update medications.")) return;
    const medication = state.medications.find((item) => item.id === request.params.id);
    if (!medication) {
      response.status(404).json({ message: "Medication not found." });
      return;
    }
    const { id, patientId, createdAt, ...updates } = request.body;
    if ("name" in updates && !hasText(updates.name)) {
      sendValidationError(response, "Please enter a medication name before saving changes.");
      return;
    }
    if ("doseAmount" in updates && !hasText(updates.doseAmount)) {
      sendValidationError(response, "Please enter a medication dose before saving changes.");
      return;
    }
    if ("name" in updates) updates.name = trimmedText(updates.name);
    if ("doseAmount" in updates) updates.doseAmount = trimmedText(updates.doseAmount);
    Object.assign(medication, updates);
    await persistenceService.persistMedication(medication);
    recordAudit({
      action: "profile_updated",
      resourceType: "medication",
      resourceId: medication.id,
      detail: `Updated medication ${medication.name}`,
    });
    response.json({ medication });
  }));

  app.delete("/api/medications/:id", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_medications", "You do not have permission to delete medications.")) return;
    const index = state.medications.findIndex((item) => item.id === request.params.id);
    if (index === -1) {
      response.status(404).json({ message: "Medication not found." });
      return;
    }
    const [medication] = state.medications.splice(index, 1);
    await persistenceService.deleteMedication(String(request.params.id));
    recordAudit({
      action: "document_deleted",
      resourceType: "medication",
      resourceId: String(request.params.id),
      detail: `Deleted medication ${medication?.name ?? request.params.id}`,
    });
    response.status(204).end();
  }));

  app.post("/api/medications/interactions", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "view_ai_insights", "Medication interaction checks are only available to caregivers and clinicians.")) return;
    const ids = (request.body?.medicationIds ?? []) as string[];
    const selected = state.medications.filter((medication) => ids.includes(medication.id));
    response.json({ ...(await aiService.interactionCheck(selected)), sample: !featureFlags.openAiEnabled });
  }));

  app.post("/api/medications/:id/log", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "log_medications", "You do not have permission to log medication doses.")) return;
    const medication = state.medications.find((item) => item.id === request.params.id);
    if (!medication) {
      response.status(404).json({ message: "Medication not found." });
      return;
    }

    const body = request.body as Partial<MedicationLogRecord>;
    const patientId = getPatient().id;
    const scheduledTime = body.scheduledTime ?? new Date().toISOString();
    const status = body.status ?? "taken";
    const existingLog = state.medicationLogs.find(
      (item) => item.medicationId === medication.id && item.patientId === patientId && item.scheduledTime === scheduledTime,
    );
    const log: MedicationLogRecord = existingLog ?? {
      id: nextId("log"),
      medicationId: medication.id,
      patientId,
      scheduledTime,
      takenAt: null,
      status,
      notes: "",
      loggedBy: getViewer().id,
      createdAt: new Date().toISOString(),
    };

    log.status = status;
    log.scheduledTime = scheduledTime;
    log.takenAt = status === "taken" ? new Date().toISOString() : null;
    log.notes = trimmedText(body.notes ?? "");
    log.loggedBy = getViewer().id;

    if (!existingLog) {
      state.medicationLogs.unshift(log);
    }
    await persistenceService.persistMedicationLog(log);
    recordActivity({
      userId: getViewer().id,
      type: "medication_logged",
      actorName: "You",
      description: `logged ${medication.name} as ${log.status}`,
    });
    recordAudit({
      action: "profile_updated",
      resourceType: "medication_log",
      resourceId: log.id,
      detail: `Logged ${medication.name} as ${log.status}`,
    });
    response.status(existingLog ? 200 : 201).json({ log, dashboard: getDashboardSummary() });
  }));

  app.get("/api/journal", (_request, response) => {
    if (!requireCapability(response, "view_journal", "You do not have access to this care journal.")) return;
    response.json({ entries: visibleData().careJournal });
  });

  app.post("/api/journal", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "log_journal", "You do not have permission to add care journal entries.")) return;
    const body = request.body as Partial<CareJournalRecord>;
    const date = trimmedText(body.date);
    const entryBody = trimmedText(body.entryBody);

    if (!hasText(date) || !hasText(entryBody)) {
      sendValidationError(response, "Please add the date and what happened before saving this care note.");
      return;
    }

    const entry: CareJournalRecord = {
      id: nextId("journal"),
      patientId: getPatient().id,
      userId: getViewer().id,
      date,
      time: trimmedText(body.time) || new Date().toTimeString().slice(0, 5),
      entryTitle: trimmedText(body.entryTitle) || (await aiService.titleForJournal(entryBody, getPatient()).catch(() => "Care note")),
      entryBody,
      mood: body.mood ?? 3,
      painLevel: body.painLevel ?? 0,
      tags: optionalStringArray(body.tags),
      severity: body.severity ?? "low",
      followUpNeeded: body.followUpNeeded ?? false,
      followUpNote: optionalText(body.followUpNote) || undefined,
      createdAt: new Date().toISOString(),
      isNew: true,
    };

    state.careJournal.unshift(entry);
    await persistenceService.persistJournalEntry(entry);
    recordActivity({
      userId: getViewer().id,
      type: "journal_added",
      actorName: "You",
      description: "added a care journal entry",
    });
    recordAudit({
      action: "profile_updated",
      resourceType: "care_journal",
      resourceId: entry.id,
      detail: `Added journal entry "${entry.entryTitle}"`,
    });
    response.status(201).json({ entry });
  }));

  app.post("/api/journal/analyze-30-days", asyncHandler(async (_request, response) => {
    if (!requireCapability(response, "view_ai_insights", "AI journal analysis is only available to caregivers and clinicians.")) return;
    response.json(await aiService.analyzeJournalPatterns(state.careJournal.slice(0, 30), getPatient()));
  }));

  app.post("/api/journal/:id/analyze", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "view_ai_insights", "AI journal analysis is only available to caregivers and clinicians.")) return;
    if (!requireCapability(response, "log_journal", "You do not have permission to save AI analysis on this care note.")) return;
    const entry = state.careJournal.find((item) => item.id === request.params.id);
    if (!entry) {
      response.status(404).json({ message: "Journal entry not found." });
      return;
    }
    const analysis = await aiService.analyzeJournalEntry(entry, getPatient());
    entry.aiAnalysis = analysis;
    await persistenceService.persistJournalEntry(entry);
    response.json({ analysis });
  }));

  app.get("/api/documents", asyncHandler(async (_request, response) => {
    if (!requireCapability(response, "view_documents", "You do not have access to patient documents.")) return;
    await persistenceService.hydrateDocumentsForPatient(getPatient().id);
    response.json({ documents: visibleData().documents });
  }));

  app.post(
    "/api/documents/upload",
    upload.single("file"),
    asyncHandler(async (request, response) => {
      if (!requireCapability(response, "upload_documents", "You do not have permission to upload documents.")) return;
      if (!request.file) {
        sendValidationError(response, "Please choose a document before uploading.");
        return;
      }
      const documentType = realFileType(request.file.buffer);
      if (!documentType || !["application/pdf", "image/jpeg", "image/png"].includes(documentType)) {
        sendValidationError(response, "Please choose a PDF, JPEG or PNG file.");
        return;
      }
      request.file.mimetype = documentType;
      const { fileUrl, storagePath } = await createSecureDocumentReference(request.file);
      const body = request.body as { category?: DocumentRecord["documentCategory"]; documentDate?: string };
      const document: DocumentRecord = {
        id: nextId("document"),
        patientId: getPatient().id,
        userId: getViewer().id,
        fileName: request.file?.originalname ?? "uploaded-document",
        fileUrl,
        storagePath,
        fileType: request.file?.mimetype.includes("pdf") ? "PDF" : "image",
        documentCategory: body.category ?? "other",
        uploadDate: new Date().toISOString().slice(0, 10),
        documentDate: body.documentDate ?? new Date().toISOString().slice(0, 10),
        aiSummary: createQueuedDocumentSummary(),
        aiActionItems: [],
        isProcessed: false,
        extractedText: "",
        processingStatus: "queued",
        processingError: undefined,
        isLowConfidence: false,
      };
      state.documents.unshift(document);
      await persistenceService.persistDocument(document);
      recordActivity({
        userId: getViewer().id,
        type: "document_uploaded",
        actorName: "You",
        description: "uploaded a new document",
      });
      recordAudit({
        action: "document_uploaded",
        resourceType: "document",
        resourceId: document.id,
        detail: `Uploaded ${document.fileName}`,
      });
      processDocumentInBackground(document.id, request.file);

      response.status(201).json({ document });
    }),
  );

  app.get("/api/documents/:id/access", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "view_documents", "You do not have access to patient documents.")) return;
    await persistenceService.hydrateDocumentsForPatient(getPatient().id);
    const document = state.documents.find(
      (item) => item.id === request.params.id && item.patientId === getPatient().id,
    );
    if (!document) {
      response.status(404).json({ message: "Document not found." });
      return;
    }

    const download = request.query.download === "1";
    const url =
      document.storagePath && supabaseAdmin
        ? await createSignedDocumentUrl(document.storagePath, download ? document.fileName : undefined)
        : document.fileUrl;

    if (!url) {
      response.status(503).json({ message: "Document access is not available right now." });
      return;
    }

    recordAudit({
      action: "document_accessed",
      resourceType: "document",
      resourceId: document.id,
      detail: `${download ? "Downloaded" : "Opened"} ${document.fileName}`,
      metadata: { viaSignedUrl: Boolean(document.storagePath) },
    });

    response.json({
      url,
      expiresInSeconds: document.storagePath ? 60 * 60 : null,
    });
  }));

  app.patch("/api/documents/:id", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "upload_documents", "You do not have permission to update documents.")) return;
    await persistenceService.hydrateDocumentsForPatient(getPatient().id);
    const document = state.documents.find((item) => item.id === request.params.id);
    if (!document) {
      response.status(404).json({ message: "Document not found." });
      return;
    }

    if (hasText(request.body?.documentCategory)) {
      document.documentCategory = request.body.documentCategory;
    }
    if (hasText(request.body?.documentDate)) {
      document.documentDate = trimmedText(request.body.documentDate);
    }

    await persistenceService.persistDocument(document);
    response.json({ document });
  }));

  app.post("/api/documents/:id/reprocess", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "upload_documents", "You do not have permission to reprocess this document.")) return;
    await persistenceService.hydrateDocumentsForPatient(getPatient().id);
    const document = state.documents.find((item) => item.id === request.params.id);
    if (!document) {
      response.status(404).json({ message: "Document not found." });
      return;
    }

    document.aiSummary = createQueuedDocumentSummary();
    document.aiActionItems = [];
    document.isProcessed = false;
    document.processingStatus = "queued";
    document.processingError = undefined;
    document.isLowConfidence = false;
    await persistenceService.persistDocument(document);
    const file = await buildStoredDocumentFile(document);
    processDocumentInBackground(document.id, file);
    recordAudit({
      action: "document_reprocessed",
      resourceType: "document",
      resourceId: document.id,
      detail: `Reprocessed ${document.fileName}`,
    });

    response.json({ document });
  }));

  app.delete("/api/documents/:id", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "upload_documents", "You do not have permission to delete documents.")) return;
    await persistenceService.hydrateDocumentsForPatient(getPatient().id);
    const index = state.documents.findIndex((item) => item.id === request.params.id);
    if (index === -1) {
      response.status(404).json({ message: "Document not found." });
      return;
    }

    const [document] = state.documents.splice(index, 1);
    if (document) {
      await persistenceService.deleteDocument(document);
    }
    recordAudit({
      action: "document_deleted",
      resourceType: "document",
      resourceId: String(request.params.id),
      detail: "Deleted a patient document",
    });
    response.status(204).end();
  }));

  app.get("/api/appointments", (_request, response) => {
    if (!requireCapability(response, "view_appointments", "You do not have access to appointments for this patient.")) return;
    response.json({ appointments: visibleData().appointments });
  });

  app.post("/api/appointments", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_appointments", "You do not have permission to create appointments.")) return;
    const body = request.body as Partial<AppointmentRecord>;
    const doctorName = trimmedText(body.doctorName);
    const appointmentDate = trimmedText(body.appointmentDate);

    if (!hasText(doctorName) || !hasText(appointmentDate)) {
      sendValidationError(response, "Please enter the doctor's name and appointment date before saving.");
      return;
    }

    const appointment: AppointmentRecord = {
      id: nextId("appointment"),
      patientId: getPatient().id,
      userId: getViewer().id,
      doctorName,
      specialty: optionalText(body.specialty),
      clinicName: optionalText(body.clinicName),
      appointmentDate,
      appointmentTime: trimmedText(body.appointmentTime) || "09:00",
      durationMinutes: optionalNumber(body.durationMinutes) ?? 30,
      address: optionalText(body.address),
      phone: optionalText(body.phone),
      videoLink: optionalText(body.videoLink) || undefined,
      purpose: optionalText(body.purpose),
      notes: optionalText(body.notes) || undefined,
      questionsToAsk: optionalStringArray(body.questionsToAsk),
      status: body.status ?? "upcoming",
      reminderSent: false,
      createdAt: new Date().toISOString(),
    };
    state.appointments.unshift(appointment);
    await persistenceService.persistAppointment(appointment);
    recordActivity({
      userId: getViewer().id,
      type: "appointment_scheduled",
      actorName: "You",
      description: `scheduled ${appointment.doctorName}`,
    });
    recordAudit({
      action: "profile_updated",
      resourceType: "appointment",
      resourceId: appointment.id,
      detail: `Created appointment with ${appointment.doctorName}`,
    });
    response.status(201).json({ appointment });
  }));

  app.patch("/api/appointments/:id", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_appointments", "You do not have permission to update appointments.")) return;
    const appointment = state.appointments.find((item) => item.id === request.params.id);
    if (!appointment) {
      response.status(404).json({ message: "Appointment not found." });
      return;
    }

    const doctorName = "doctorName" in request.body ? trimmedText(request.body.doctorName) : appointment.doctorName;
    const appointmentDate = "appointmentDate" in request.body ? trimmedText(request.body.appointmentDate) : appointment.appointmentDate;
    if (!hasText(doctorName) || !hasText(appointmentDate)) {
      sendValidationError(response, "Please enter the doctor's name and appointment date before saving.");
      return;
    }

    appointment.doctorName = doctorName;
    appointment.specialty = "specialty" in request.body ? optionalText(request.body.specialty) : appointment.specialty;
    appointment.clinicName = "clinicName" in request.body ? optionalText(request.body.clinicName) : appointment.clinicName;
    appointment.appointmentDate = appointmentDate;
    appointment.appointmentTime = "appointmentTime" in request.body ? optionalText(request.body.appointmentTime) || appointment.appointmentTime : appointment.appointmentTime;
    appointment.durationMinutes = "durationMinutes" in request.body ? optionalNumber(request.body.durationMinutes) ?? appointment.durationMinutes : appointment.durationMinutes;
    appointment.address = "address" in request.body ? optionalText(request.body.address) : appointment.address;
    appointment.phone = "phone" in request.body ? optionalText(request.body.phone) : appointment.phone;
    appointment.purpose = "purpose" in request.body ? optionalText(request.body.purpose) : appointment.purpose;
    appointment.questionsToAsk = "questionsToAsk" in request.body ? optionalStringArray(request.body.questionsToAsk) : appointment.questionsToAsk;
    appointment.status = "status" in request.body ? request.body.status : appointment.status;

    await persistenceService.persistAppointment(appointment);
    recordActivity({
      userId: getViewer().id,
      type: "appointment_scheduled",
      actorName: getViewer().name.split(" ")[0],
      description: `updated ${appointment.doctorName}`,
    });
    recordAudit({
      action: "profile_updated",
      resourceType: "appointment",
      resourceId: appointment.id,
      detail: `Updated appointment with ${appointment.doctorName}`,
    });

    response.json({ appointment });
  }));

  app.post("/api/appointments/suggest-questions", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "view_appointments", "You do not have access to appointment suggestions.")) return;
    response.json(await aiService.suggestAppointmentQuestions(getPatient(), request.body ?? {}));
  }));

  app.post("/api/appointments/:id/prep-summary-email", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "view_appointments", "You do not have permission to email appointment prep summaries.")) return;
    const data = visibleData();
    const appointment = data.appointments.find((item) => item.id === request.params.id);
    if (!appointment) {
      response.status(404).json({ message: "Appointment not found." });
      return;
    }

    const relevantJournal = data.careJournal.slice(0, 3);
    const medications = data.medications.filter((item) => item.isActive);
    const recentVitals = data.healthVitals.slice(0, 3);
    const emailHtml = `
      <h1>Appointment prep summary</h1>
      <p><strong>Patient:</strong> ${escapeHtml(getPatient().name)}</p>
      <p><strong>Doctor:</strong> ${escapeHtml(appointment.doctorName)} (${escapeHtml(appointment.specialty || "Specialist")})</p>
      <p><strong>When:</strong> ${escapeHtml(appointment.appointmentDate)} at ${escapeHtml(appointment.appointmentTime)}</p>
      <p><strong>Purpose:</strong> ${escapeHtml(appointment.purpose || "General follow-up")}</p>
      <h2>Questions to ask</h2>
      <ul>${appointment.questionsToAsk.map((item) => `<li>${escapeHtml(item)}</li>`).join("") || "<li>Add your questions in CareCircle before the visit.</li>"}</ul>
      <h2>Recent journal notes</h2>
      <ul>${relevantJournal.map((entry) => `<li>${escapeHtml(entry.entryTitle)}: ${escapeHtml(entry.entryBody)}</li>`).join("")}</ul>
      <h2>Current medications</h2>
      <ul>${medications.map((item) => `<li>${escapeHtml(item.name)} ${escapeHtml(item.doseAmount)}${escapeHtml(item.doseUnit)} - ${escapeHtml(item.purpose)}</li>`).join("")}</ul>
      <h2>Recent vitals</h2>
      <ul>${recentVitals.map((item) => `<li>${escapeHtml(item.date)}: BP ${item.bloodPressureSystolic ?? "--"}/${item.bloodPressureDiastolic ?? "--"}, glucose ${item.bloodGlucose ?? "--"}</li>`).join("")}</ul>
    `;

    await emailService.send(getViewer().email, `Prep summary for ${appointment.doctorName}`, emailHtml);
    response.status(201).json({ sentTo: getViewer().email });
  }));

  app.post("/api/appointments/:id/follow-up", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_appointments", "You do not have permission to save appointment follow-up notes.")) return;
    const appointment = state.appointments.find((item) => item.id === request.params.id);
    if (!appointment) {
      response.status(404).json({ message: "Appointment not found." });
      return;
    }
    const notes = trimmedText(request.body?.notes);
    if (!hasText(notes)) {
      sendValidationError(response, "Please write what was discussed before saving follow-up notes.");
      return;
    }
    appointment.followUpSummary = notes;
    appointment.status = "completed";
    await persistenceService.persistAppointment(appointment);
    response.json(await aiService.extractAppointmentFollowUp(notes, getPatient()));
  }));

  app.delete("/api/appointments/:id", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_appointments", "You do not have permission to delete appointments.")) return;
    const index = state.appointments.findIndex((item) => item.id === request.params.id);
    if (index === -1) {
      response.status(404).json({ message: "Appointment not found." });
      return;
    }
    state.appointments.splice(index, 1);
    await persistenceService.deleteAppointment(String(request.params.id));
    recordAudit({
      action: "profile_updated",
      resourceType: "appointment",
      resourceId: String(request.params.id),
      detail: "Deleted an appointment",
    });
    response.status(204).end();
  }));

  app.get("/api/vitals", (_request, response) => {
    if (!requireCapability(response, "view_vitals", "You do not have access to health vitals for this patient.")) return;
    response.json({ vitals: visibleData().healthVitals });
  });

  app.post("/api/vitals", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "log_vitals", "You do not have permission to log vitals.")) return;
    const body = request.body as Partial<HealthVitalsRecord>;
    const date = trimmedText(body.date);
    const notes = trimmedText(body.notes);
    const vitalValues = {
      bloodPressureSystolic: optionalNumber(body.bloodPressureSystolic),
      bloodPressureDiastolic: optionalNumber(body.bloodPressureDiastolic),
      heartRate: optionalNumber(body.heartRate),
      bloodGlucose: optionalNumber(body.bloodGlucose),
      weight: optionalNumber(body.weight),
      temperature: optionalNumber(body.temperature),
      oxygenSaturation: optionalNumber(body.oxygenSaturation),
      painLevel: optionalNumber(body.painLevel),
    };
    const hasAnyReading = Object.values(vitalValues).some((value) => value !== undefined);

    if (!hasText(date) || (!hasAnyReading && !hasText(notes))) {
      sendValidationError(response, "Please add the date and at least one reading or note before saving.");
      return;
    }

    const vital: HealthVitalsRecord = {
      id: nextId("vital"),
      patientId: getPatient().id,
      loggedBy: getViewer().id,
      date,
      time: trimmedText(body.time) || new Date().toTimeString().slice(0, 5),
      ...vitalValues,
      notes: notes || undefined,
      createdAt: new Date().toISOString(),
    };
    state.healthVitals.unshift(vital);
    await persistenceService.persistVital(vital);
    recordActivity({
      userId: getViewer().id,
      type: "vital_logged",
      actorName: "You",
      description: "logged new vitals",
    });
    recordAudit({
      action: "profile_updated",
      resourceType: "health_vital",
      resourceId: vital.id,
      detail: "Logged vital signs",
    });
    response.status(201).json({ vital });
  }));

  app.post("/api/vitals/analyze", asyncHandler(async (_request, response) => {
    if (!requireCapability(response, "view_ai_insights", "AI vitals analysis is only available to caregivers and clinicians.")) return;
    response.json(await aiService.analyzeVitals(state.healthVitals.slice(0, 30), getPatient()));
  }));

  app.get("/api/family", (_request, response) => {
    if (!requireCapability(response, "view_family", "You do not have access to the family hub.")) return;
    const { activityEvents, activityReactions, familyMessages } = visibleData();
    response.json({
      familyMembers: buildFamilyRoster(),
      feed: activityEvents,
      reactions: activityReactions,
      messages: familyMessages,
    });
  });

  app.post("/api/family/invite", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_family", "You do not have permission to invite family members.")) return;
    const body = request.body as { name?: string; email: string; relationship?: string; role?: FamilyMemberRecord["role"] };
    const email = trimmedText(body.email);
    if (!emailPattern.test(email)) {
      sendValidationError(response, "Please enter a valid email address before sending an invite.");
      return;
    }

    const existingAccess = state.patientAccess.find(
      (record) =>
        record.patientId === getPatient().id &&
        record.email.toLowerCase() === email.toLowerCase() &&
        record.joinStatus !== "revoked",
    );
    if (existingAccess) {
      response.status(409).json({ message: "That email already has an active or pending invite for this patient." });
      return;
    }

    const invite = await createInvite(body);
    recordActivity({
      userId: getViewer().id,
      type: "invite_sent",
      actorName: "You",
      description: `invited ${invite.name} to CareCircle`,
    });
    recordAudit({
      action: "invite_sent",
      resourceType: "family_member",
      resourceId: invite.id,
      detail: `Invited ${invite.email}`,
    });
    response.status(201).json({ invite, familyMembers: buildFamilyRoster() });
  }));

  app.post("/api/family/invite/:token/accept", asyncHandler(async (request, response) => {
    const identity = response.locals.identity as Identity;
    const viewer = (await authService.loadViewer(identity))!;
    const invite = await acceptInvite(identity, viewer, String(request.params.token));
    const snapshot = await openPatient(identity, invite.patientId);
    runWithRequestScope({ snapshot, viewerId: viewer.id, patientId: invite.patientId }, () =>
      recordAudit({
        action: "invite_accepted",
        resourceType: "family_member",
        resourceId: invite.id,
        detail: `Accepted invite for ${invite.email}`,
      }),
    );
    response.json({ invite: { patientId: invite.patientId, accessRole: invite.accessRole } });
  }));

  app.post("/api/family/invite/:id/resend", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_family", "You do not have permission to resend invites.")) return;
    const invite = state.patientAccess.find(
      (record) => record.id === request.params.id && record.patientId === getPatient().id && record.joinStatus === "pending",
    );
    if (!invite) {
      response.status(404).json({ message: "Invite not found." });
      return;
    }

    invite.updatedAt = new Date().toISOString();
    await persistenceService.persistPatientAccess(invite);
    recordAudit({
      action: "invite_resend",
      resourceType: "family_member",
      resourceId: invite.id,
      detail: `Resent invite to ${invite.email}`,
    });
    await sendInviteEmail(invite);
    response.json({ invite });
  }));

  app.delete("/api/family/invite/:id", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_family", "You do not have permission to cancel invites.")) return;
    const index = state.patientAccess.findIndex(
      (record) => record.id === request.params.id && record.patientId === getPatient().id && record.joinStatus === "pending",
    );
    if (index === -1) {
      response.status(404).json({ message: "Pending invite not found." });
      return;
    }

    state.patientAccess.splice(index, 1);
    await persistenceService.deletePatientAccess(String(request.params.id));
    recordAudit({
      action: "invite_cancel",
      resourceType: "family_member",
      resourceId: String(request.params.id),
      detail: "Cancelled a pending family invite",
    });
    response.status(204).end();
  }));

  app.delete("/api/family/members/:id", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_family", "You do not have permission to remove family members.")) return;
    const member = state.patientAccess.find(
      (record) => record.id === request.params.id && record.patientId === getPatient().id,
    );
    if (!member) {
      response.status(404).json({ message: "Family member not found." });
      return;
    }
    if (member.userId === getPatient().userId || member.userId === getViewer().id) {
      sendForbidden(response, "The primary caregiver cannot be removed from the record.");
      return;
    }

    member.joinStatus = "revoked";
    member.updatedAt = new Date().toISOString();
    await persistenceService.persistPatientAccess(member);
    recordAudit({
      action: "access_status_updated",
      resourceType: "family_member",
      resourceId: String(request.params.id),
      detail: "Removed a family member from the patient roster",
    });
    response.status(204).end();
  }));

  app.post("/api/family/feed/:id/reactions", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "view_family", "You do not have permission to react to family updates.")) return;
    const event = state.activityEvents.find((item) => item.id === request.params.id);
    if (!event) {
      response.status(404).json({ message: "Activity event not found." });
      return;
    }
    const reaction = {
      id: nextId("reaction"),
      eventId: event.id,
      userId: getViewer().id,
      emoji: String(request.body?.emoji ?? "heart"),
      createdAt: new Date().toISOString(),
    };
    state.activityReactions.unshift(reaction);
    await persistenceService.persistActivityReaction(reaction);
    response.status(201).json({ reaction });
  }));

  app.get("/api/family/messages", (_request, response) => {
    if (!requireCapability(response, "view_family", "You do not have access to the family chat.")) return;
    response.json({
      messages: visibleData().familyMessages,
      typing: [],
    });
  });

  app.post("/api/family/messages", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "view_family", "You do not have permission to send family messages.")) return;
    const messageText = trimmedText(request.body?.content ?? request.body?.messageText);
    if (!hasText(messageText)) {
      sendValidationError(response, "Please write a message before sending it.");
      return;
    }

    const message: FamilyMessageRecord = {
      id: nextId("family_message"),
      patientId: getPatient().id,
      userId: getViewer().id,
      userName: getViewer().name,
      userAvatarUrl: getViewer().photoUrl,
      messageText,
      createdAt: new Date().toISOString(),
      isPinned: false,
    };
    addFamilyMessage(message);
    await persistenceService.persistFamilyMessage(message);
    recordActivity({
      userId: getViewer().id,
      type: "message_sent",
      actorName: getViewer().name.split(" ")[0],
      description: "sent a family message",
    });
    recordAudit({
      action: "profile_updated",
      resourceType: "family_message",
      resourceId: message.id,
      detail: "Sent a family chat message",
    });
    response.status(201).json({ message });
  }));

  app.patch("/api/family/messages/:id/pin", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_family", "You do not have permission to pin family messages.")) return;
    const message = updateFamilyMessage(String(request.params.id), {
      isPinned: request.body?.isPinned ?? true,
    });
    if (!message) {
      response.status(404).json({ message: "Family message not found." });
      return;
    }

    await persistenceService.persistFamilyMessage(message);
    response.json({ message });
  }));

  app.get("/api/tasks", (_request, response) => {
    if (!requireCapability(response, "view_tasks", "You do not have access to the care board.")) return;
    response.json({ tasks: visibleData().tasks });
  });

  app.post("/api/tasks", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_tasks", "You do not have permission to create tasks.")) return;
    const body = request.body as Partial<TaskRecord>;
    const title = trimmedText(body.title);
    const dueDate = trimmedText(body.dueDate);

    if (!hasText(title) || !hasText(dueDate)) {
      sendValidationError(response, "Please enter a task title and due date before saving.");
      return;
    }

    const task: TaskRecord = {
      id: nextId("task"),
      patientId: getPatient().id,
      createdBy: getViewer().id,
      assignedTo: trimmedText(body.assignedTo) || getViewer().id,
      title,
      description: optionalText(body.description),
      category: body.category ?? "other",
      priority: body.priority ?? "medium",
      dueDate,
      dueTime: trimmedText(body.dueTime) || undefined,
      recurrence: body.recurrence ?? "none",
      status: body.status ?? "todo",
      aiSuggested: body.aiSuggested ?? false,
      createdAt: new Date().toISOString(),
    };
    state.tasks.unshift(task);
    await persistenceService.persistTask(task);
    recordActivity({
      userId: getViewer().id,
      type: "task_updated",
      actorName: getViewer().name.split(" ")[0],
      description: `added "${task.title}" to the care board`,
    });
    recordAudit({
      action: "profile_updated",
      resourceType: "task",
      resourceId: task.id,
      detail: `Created task "${task.title}"`,
    });
    response.status(201).json({ task });
  }));

  app.patch("/api/tasks/:id", asyncHandler(async (request, response) => {
    const task = state.tasks.find((item) => item.id === request.params.id);
    if (!task) {
      response.status(404).json({ message: "Task not found." });
      return;
    }
    const viewer = getViewer();
    const canManageTasks = Boolean(getViewerAccess()?.capabilities.includes("manage_tasks"));
    const canCompleteTasks = Boolean(getViewerAccess()?.capabilities.includes("complete_tasks"));
    const nextStatus = "status" in request.body ? request.body.status : task.status;
    const completionOnlyUpdate =
      Object.keys(request.body ?? {}).every((key) => key === "status") &&
      nextStatus === "done" &&
      task.assignedTo === viewer.id;
    if (!canManageTasks && !(canCompleteTasks && completionOnlyUpdate)) {
      sendForbidden(response, "You do not have permission to update tasks.");
      return;
    }
    const { id, patientId, createdBy, createdAt, ...updates } = request.body;
    if ("title" in updates && !hasText(updates.title)) {
      sendValidationError(response, "Please enter a task title before saving changes.");
      return;
    }
    if ("dueDate" in updates && !hasText(updates.dueDate)) {
      sendValidationError(response, "Please enter a due date before saving changes.");
      return;
    }
    if ("title" in updates) updates.title = trimmedText(updates.title);
    if ("dueDate" in updates) updates.dueDate = trimmedText(updates.dueDate);
    const previousStatus = task.status;
    Object.assign(task, updates);
    if (task.status === "done") {
      task.completedAt = new Date().toISOString();
      recordActivity({
        userId: viewer.id,
        type: "task_completed",
        actorName: viewer.name.split(" ")[0],
        description: `completed ${task.title}`,
      });
    } else if (previousStatus !== task.status) {
      recordActivity({
        userId: viewer.id,
        type: "task_updated",
        actorName: viewer.name.split(" ")[0],
        description: `moved "${task.title}" to ${task.status.replaceAll("_", " ")}`,
      });
    }
    await persistenceService.persistTask(task);
    recordAudit({
      action: "profile_updated",
      resourceType: "task",
      resourceId: task.id,
      detail: `Updated task "${task.title}"`,
    });
    response.json({ task });
  }));

  app.delete("/api/tasks/:id", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_tasks", "You do not have permission to delete tasks.")) return;
    const index = state.tasks.findIndex((item) => item.id === request.params.id);
    if (index === -1) {
      response.status(404).json({ message: "Task not found." });
      return;
    }
    state.tasks.splice(index, 1);
    await persistenceService.deleteTask(String(request.params.id));
    recordAudit({
      action: "profile_updated",
      resourceType: "task",
      resourceId: String(request.params.id),
      detail: "Deleted a task",
    });
    response.status(204).end();
  }));

  app.post("/api/tasks/suggestions", asyncHandler(async (_request, response) => {
    if (!requireCapability(response, "manage_tasks", "You do not have access to task suggestions.")) return;
    response.json(await aiService.suggestTasks(getPatient()));
  }));


  app.get("/api/emergency", (_request, response) => {
    if (!requireCapability(response, "view_emergency", "You do not have access to emergency tools.")) return;
    response.json({ protocols: state.emergencyProtocols, patient: viewerPatient() });
  });

  app.get("/api/emergency/patient-card", (_request, response) => {
    if (!requireCapability(response, "view_emergency", "You do not have permission to view the emergency patient card.")) return;
    response.json({
      patient: viewerPatient(),
      medications: state.medications.filter((item) => item.isActive),
      familyMembers: buildFamilyRoster(),
    });
  });

  app.post("/api/emergency/generate", asyncHandler(async (_request, response) => {
    if (!requireCapability(response, "share_emergency", "You do not have permission to regenerate emergency protocols.")) return;
    const result = await aiService.generateEmergencyProtocols(getPatient(), state.medications.filter((item) => item.isActive));
    state.emergencyProtocols = result.protocols;
    response.json(result);
  }));

  app.post("/api/emergency/share-link", (request, response) => {
    if (!requireCapability(response, "share_emergency", "You do not have permission to create public emergency links.")) return;
    const protocolId = trimmedText(request.body?.protocolId);
    const protocol =
      state.emergencyProtocols.find((item) => item.id === protocolId) ?? state.emergencyProtocols[0];
    if (!protocol) {
      response.status(404).json({ message: "Emergency protocol not found." });
      return;
    }

    recordAudit({
      action: "emergency_share_link",
      resourceType: "emergency_protocol",
      resourceId: protocol.id,
      detail: `Created emergency share link for ${protocol.title}`,
    });
    response.json({
      url: `${env.backendUrl}/api/public/emergency/${protocol.shareToken}`,
      protocol,
    });
  });

  // The card is kept on a fridge or in a wallet, so its link never ends by itself. If it is lost, this cancels it.
  app.post("/api/emergency/share-link/cancel", asyncHandler(async (_request, response) => {
    if (!requireCapability(response, "share_emergency", "You do not have permission to cancel emergency links.")) return;
    for (const protocol of state.emergencyProtocols) {
      const shareToken = nextId("share");
      await persistenceService.updateShareToken(protocol.id, shareToken);
      protocol.shareToken = shareToken;
    }
    recordAudit({
      action: "emergency_share_link",
      resourceType: "emergency_protocol",
      detail: "Cancelled every earlier emergency link",
    });
    response.json({ cancelled: state.emergencyProtocols.length });
  }));

  app.post("/api/emergency/share-email", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "share_emergency", "You do not have permission to email emergency information.")) return;
    const selectedIds = Array.isArray(request.body?.familyMemberIds) ? request.body.familyMemberIds : [];
    const recipients = buildFamilyRoster().filter((member) => member.joinStatus === "active" && selectedIds.includes(member.id));
    if (!recipients.length) {
      sendValidationError(response, "Please choose at least one family member.");
      return;
    }

    const buffer = exportService.buildEmergencyCardPdf(getPatient(), state.medications.filter((item) => item.isActive));
    await emailService.send(
      recipients.map((member) => member.email),
      `Emergency information for ${getPatient().preferredName ?? getPatient().name}`,
      `<p>Attached is the latest CareCircle emergency information for ${escapeHtml(getPatient().name)}.</p>`,
      {
        attachments: [
          {
            filename: `CareCircle_Emergency_${(getPatient().preferredName ?? getPatient().name).replaceAll(" ", "_")}_${new Date().toISOString().slice(0, 10)}.pdf`,
            content: buffer,
          },
        ],
      },
    );

    recordAudit({
      action: "emergency_share_email",
      resourceType: "emergency_protocol",
      detail: `Shared emergency information with ${recipients.length} family members`,
    });

    response.status(201).json({ sent: recipients.length });
  }));

  app.get("/api/emergency/card/pdf", (_request, response) => {
    if (!requireCapability(response, "view_emergency", "You do not have permission to download the emergency card.")) return;
    const buffer = exportService.buildEmergencyCardPdf(getPatient(), state.medications.filter((item) => item.isActive));
    response.setHeader("Content-Type", "application/pdf");
    response.setHeader("Content-Disposition", 'attachment; filename="carecircle-emergency-card.pdf"');
    response.send(buffer);
  });

  app.get("/api/emergency/:id/pdf", (request, response) => {
    if (!requireCapability(response, "view_emergency", "You do not have permission to download this emergency protocol.")) return;
    const protocol = state.emergencyProtocols.find((item) => item.id === request.params.id);
    if (!protocol) {
      response.status(404).json({ message: "Emergency protocol not found." });
      return;
    }
    const buffer = exportService.buildEmergencyProtocolPdf(getPatient(), protocol);
    response.setHeader("Content-Type", "application/pdf");
    response.setHeader("Content-Disposition", `attachment; filename="${protocol.title.toLowerCase().replaceAll(" ", "-")}.pdf"`);
    response.send(buffer);
  });

  app.get("/api/public/emergency/:shareToken", asyncHandler(async (request, response) => {
    const shared = await findEmergencyShare(String(request.params.shareToken));
    if (!shared) {
      response.status(404).json({ message: "Share link not found." });
      return;
    }
    response.json(shared);
  }));

  app.get("/api/care-chat/sessions", (_request, response) => {
    if (!requireCapability(response, "view_dashboard", "You do not have access to CareCircle AI chat.")) return;
    const { chatSessions, chatMessages } = visibleData();
    response.json({ sessions: chatSessions, messages: chatMessages });
  });

  app.post("/api/care-chat/sessions", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "view_dashboard", "You do not have access to CareCircle AI chat.")) return;
    const title = String(request.body?.title ?? "New Conversation");
    const session = {
      id: nextId("chat_session"),
      patientId: getPatient().id,
      userId: getViewer().id,
      title,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    state.chatSessions.unshift(session);
    await persistenceService.persistChatSession(session);
    response.status(201).json({ session });
  }));

  app.get("/api/care-chat/sessions/:id/messages", (request, response) => {
    if (!requireCapability(response, "view_dashboard", "You do not have access to CareCircle AI chat.")) return;
    if (!state.chatSessions.some((item) => item.id === request.params.id && item.userId === getViewer().id)) {
      response.status(404).json({ message: "Chat session not found." });
      return;
    }
    response.json({ messages: visibleData().chatMessages.filter((message) => message.sessionId === request.params.id) });
  });

  app.post("/api/care-chat/sessions/:id/messages", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "view_dashboard", "You do not have access to CareCircle AI chat.")) return;
    const session = state.chatSessions.find((item) => item.id === request.params.id && item.userId === getViewer().id);
    if (!session) {
      response.status(404).json({ message: "Chat session not found." });
      return;
    }

    const prompt = String(request.body?.content ?? "");
    const userMessage = {
      id: nextId("chat_message"),
      sessionId: session.id,
      patientId: getPatient().id,
      userId: getViewer().id,
      role: "user" as const,
      content: prompt,
      createdAt: new Date().toISOString(),
    };
    state.chatMessages.push(userMessage);

    const data = visibleData();
    const reply = await aiService.careChatReply({
      patient: getPatient(),
      prompt,
      recentJournal: data.careJournal.slice(0, 3),
      medications: data.medications.filter((item) => item.isActive),
    });

    const assistantMessage = {
      id: nextId("chat_message"),
      sessionId: session.id,
      patientId: getPatient().id,
      role: "assistant" as const,
      content: reply,
      createdAt: new Date().toISOString(),
    };
    state.chatMessages.push(assistantMessage);
    session.updatedAt = new Date().toISOString();
    await persistenceService.persistChatSession(session);
    await persistenceService.persistChatMessage(userMessage);
    await persistenceService.persistChatMessage(assistantMessage);
    addActivity({
      userId: getViewer().id,
      type: "message_sent",
      actorName: "You",
      description: "sent a care chat message",
    });
    response.status(201).json({ userMessage, assistantMessage });
  }));

  app.post("/api/care-chat/emotional-checkin", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "view_dashboard", "You do not have access to CareCircle AI chat.")) return;
    const feeling = String(request.body?.feeling ?? "");
    const reply = await aiService.emotionalCheckInReply(feeling, getPatient());
    response.json({ reply });
  }));

  app.get("/api/settings", (_request, response) => {
    response.json({
      viewer: getViewer(),
      patient: viewerPatient(),
      settings: state.settings.find((item) => item.userId === getViewer().id),
      notifications: visibleData().notifications,
      securityAuditLogs: visibleData().securityAuditLogs,
    });
  });

  app.put("/api/settings/profile", asyncHandler(async (request, response) => {
    const viewer = getViewer();
    const name = trimmedText(request.body?.name);
    const phone = trimmedText(request.body?.phone);
    const photoUrl = trimmedText(request.body?.photoUrl);

    if (!hasText(name)) {
      sendValidationError(response, "Please enter your full name before saving.");
      return;
    }

    if (hasText(phone) && !phonePattern.test(phone)) {
      sendValidationError(response, "Please enter a phone number like +1 555-123-4567.");
      return;
    }

    viewer.name = name;
    viewer.phone = phone || undefined;
    viewer.photoUrl = photoUrl || viewer.photoUrl;
    viewer.lastLogin = new Date().toISOString();
    const current = state.settings.find((item) => item.userId === viewer.id);
    if (current) {
      current.updatedAt = new Date().toISOString();
    }
    await persistenceService.persistUser(viewer);
    if (current) {
      await persistenceService.persistSettings(current);
    }

    recordAudit({
      action: "profile_updated",
      resourceType: "profile",
      resourceId: viewer.id,
      detail: "Updated caregiver profile",
    });
    response.json({ viewer, updatedAt: current?.updatedAt ?? new Date().toISOString() });
  }));

  app.post("/api/settings/profile/email-change/request", asyncHandler(async (request, response) => {
    const email = trimmedText(request.body?.email).toLowerCase();
    if (!emailPattern.test(email)) {
      sendValidationError(response, "Please enter a valid email address.");
      return;
    }
    if (isDemoAccount(getViewer().email)) {
      sendForbidden(response, "This demo account is shared, so its email cannot change. To try this, create your own account.");
      return;
    }

    const token = nextId("email_change");
    addPendingEmailUpdate({
      id: nextId("pending_email"),
      userId: getViewer().id,
      nextEmail: email,
      token,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString(),
    });

    const confirmUrl = `${env.frontendUrl}/settings?confirmEmail=${encodeURIComponent(token)}`;
    await emailService.send(email, "Confirm your CareCircle email change", `<p>Tap below to confirm your new CareCircle email address.</p><p><a href="${confirmUrl}">${confirmUrl}</a></p>`);
    recordAudit({
      action: "profile_updated",
      resourceType: "profile",
      resourceId: getViewer().id,
      detail: `Requested email change to ${email}`,
    });
    response.status(201).json({ message: `We sent a confirmation link to ${email}.` });
  }));

  app.post("/api/settings/profile/email-change/confirm", asyncHandler(async (request, response) => {
    const token = trimmedText(request.body?.token);
    const pending = getPendingEmailUpdateByToken(token);
    if (!pending || pending.confirmedAt || pending.userId !== getViewer().id) {
      response.status(404).json({ message: "That confirmation link is no longer valid." });
      return;
    }

    if (new Date(pending.expiresAt).getTime() < Date.now()) {
      response.status(410).json({ message: "That confirmation link has expired. Please request a new one." });
      return;
    }

    pending.confirmedAt = new Date().toISOString();
    const viewer = getViewer();
    authService.moveLocalPassword(viewer.email, pending.nextEmail);
    viewer.email = pending.nextEmail;
    await persistenceService.persistUser(viewer);
    recordAudit({
      action: "profile_updated",
      resourceType: "profile",
      resourceId: viewer.id,
      detail: `Confirmed email change to ${pending.nextEmail}`,
    });
    response.json({ viewer });
  }));

  app.put("/api/settings/patient", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "edit_patient", "You do not have permission to update the patient profile.")) return;
    const patient = getPatient();
    const name = trimmedText(request.body?.name);
    if (!hasText(name)) {
      sendValidationError(response, "Please enter your loved one's name before saving.");
      return;
    }

    patient.name = name;
    patient.dateOfBirth = trimmedText(request.body?.dateOfBirth) || patient.dateOfBirth;
    patient.photoUrl = trimmedText(request.body?.photoUrl) || patient.photoUrl;
    patient.primaryDiagnosis = trimmedText(request.body?.primaryDiagnosis) || patient.primaryDiagnosis;
    patient.secondaryConditions = optionalStringArray(request.body?.secondaryConditions);
    patient.primaryDoctorName = trimmedText(request.body?.primaryDoctorName) || patient.primaryDoctorName;
    patient.primaryDoctorPhone = trimmedText(request.body?.primaryDoctorPhone) || patient.primaryDoctorPhone;
    patient.hospitalPreference = trimmedText(request.body?.hospitalPreference) || patient.hospitalPreference;
    patient.insuranceProvider = trimmedText(request.body?.insuranceProvider) || patient.insuranceProvider;
    patient.insuranceId = trimmedText(request.body?.insuranceId) || patient.insuranceId;
    patient.bloodType = trimmedText(request.body?.bloodType) || patient.bloodType;
    patient.allergies = optionalStringArray(request.body?.allergies);
    patient.mobilityLevel = trimmedText(request.body?.mobilityLevel) || patient.mobilityLevel;
    patient.updatedAt = new Date().toISOString();
    await persistenceService.persistPatient(patient);

    addActivity({
      userId: getViewer().id,
      type: "patient_updated",
      actorName: getViewer().name.split(" ")[0],
      description: "updated the patient profile",
    });
    recordAudit({
      action: "patient_updated",
      resourceType: "patient",
      resourceId: patient.id,
      detail: `Updated patient profile for ${patient.name}`,
    });

    response.json({ patient });
  }));

  app.get("/api/settings/access", (_request, response) => {
    if (!requireCapability(response, "manage_family", "You do not have permission to manage care team access.")) return;
    response.json({
      patientAccess: state.patientAccess.filter((record) => record.patientId === getPatient().id),
      familyMembers: buildFamilyRoster(),
    });
  });

  app.patch("/api/settings/access/:id", asyncHandler(async (request, response) => {
    if (!requireCapability(response, "manage_family", "You do not have permission to manage care team access.")) return;

    const accessRecord = state.patientAccess.find(
      (record) => record.id === request.params.id && record.patientId === getPatient().id,
    );
    if (!accessRecord) {
      response.status(404).json({ message: "Care team access record not found." });
      return;
    }

    if (accessRecord.userId === getViewer().id || accessRecord.accessRole === "primary_caregiver") {
      sendForbidden(response, "The primary caregiver's own access cannot be edited here.");
      return;
    }

    const permissionPatch: Partial<PatientPermissionSet> = {};
    if (isObject(request.body?.permissions)) {
      Object.assign(permissionPatch, request.body.permissions);
    } else if (Array.isArray(request.body?.capabilities)) {
      const capabilities = request.body.capabilities.filter((item: unknown): item is string => typeof item === "string");
      Object.assign(permissionPatch, {
        canViewMedications: capabilities.includes("view_medications"),
        canManageMedications: capabilities.includes("manage_medications"),
        canLogMedications: capabilities.includes("log_medications"),
        canViewJournal: capabilities.includes("view_journal"),
        canLogJournal: capabilities.includes("log_journal"),
        canViewDocuments: capabilities.includes("view_documents"),
        canUploadDocuments: capabilities.includes("upload_documents"),
        canViewAppointments: capabilities.includes("view_appointments"),
        canManageAppointments: capabilities.includes("manage_appointments"),
        canViewVitals: capabilities.includes("view_vitals"),
        canLogVitals: capabilities.includes("log_vitals"),
        canViewFamily: capabilities.includes("view_family"),
        canManageFamily: capabilities.includes("manage_family"),
        canViewTasks: capabilities.includes("view_tasks"),
        canManageTasks: capabilities.includes("manage_tasks"),
        canCompleteTasks: capabilities.includes("complete_tasks"),
        canViewEmergency: capabilities.includes("view_emergency"),
        canShareEmergency: capabilities.includes("share_emergency"),
        canEditPatient: capabilities.includes("edit_patient"),
        canExportData: capabilities.includes("export_data"),
        canAddClinicalNotes: capabilities.includes("add_clinical_notes"),
        canAcceptInvites: capabilities.includes("accept_invites"),
        canViewInsurance: capabilities.includes("view_insurance"),
        canViewAiInsights: capabilities.includes("view_ai_insights"),
        canViewAuditLog: capabilities.includes("view_audit_log"),
      });
    }

    // Restoring someone who never accepted makes the invite pending again. Only accepting it gives access.
    const nextJoinStatus =
      request.body?.joinStatus === "revoked"
        ? "revoked"
        : request.body?.joinStatus === "active"
          ? accessRecord.userId ? "active" : "pending"
          : undefined;
    const permissionsChanged = Object.keys(permissionPatch).length > 0;
    const statusChanged = typeof nextJoinStatus === "string" && nextJoinStatus !== accessRecord.joinStatus;

    if (!permissionsChanged && !statusChanged) {
      response.json({ access: accessRecord });
      return;
    }

    if (permissionsChanged) {
      mergeAccessPermissions(accessRecord, permissionPatch);
      recordAudit({
        action: "permissions_updated",
        resourceType: "patient_access",
        resourceId: accessRecord.id,
        detail: `Updated permissions for ${accessRecord.name || accessRecord.email}`,
      });
    }

    if (statusChanged) {
      accessRecord.joinStatus = nextJoinStatus;
      accessRecord.updatedAt = new Date().toISOString();
      recordAudit({
        action: "access_status_updated",
        resourceType: "patient_access",
        resourceId: accessRecord.id,
        detail: `${nextJoinStatus === "revoked" ? "Revoked" : "Restored"} access for ${accessRecord.name || accessRecord.email}`,
      });
    }

    await persistenceService.persistPatientAccess(accessRecord);
    response.json({
      access: accessRecord,
      patientAccess: state.patientAccess.filter((record) => record.patientId === getPatient().id),
      familyMembers: buildFamilyRoster(),
    });
  }));

  app.patch("/api/settings/notifications", asyncHandler(async (request, response) => {
    const viewer = getViewer();
    viewer.notificationPreferences = {
      ...viewer.notificationPreferences,
      ...request.body,
    };
    await persistenceService.persistUser(viewer);
    recordAudit({
      action: "notification_updated",
      resourceType: "notification_preferences",
      resourceId: viewer.id,
      detail: "Updated notification settings",
    });
    response.json({ notificationPreferences: viewer.notificationPreferences });
  }));

  app.patch("/api/settings/display", asyncHandler(async (request, response) => {
    const current = state.settings.find((item) => item.userId === getViewer().id);
    if (current) {
      current.display = {
        ...current.display,
        ...request.body,
      };
      current.updatedAt = new Date().toISOString();
      await persistenceService.persistSettings(current);
    }
    recordAudit({
      action: "display_updated",
      resourceType: "display_preferences",
      resourceId: getViewer().id,
      detail: "Updated display settings",
    });
    response.json({ settings: current });
  }));

  app.put("/api/settings", asyncHandler(async (request, response) => {
    const current = state.settings.find((item) => item.userId === getViewer().id);
    if (current && request.body?.display) {
      current.display = {
        ...current.display,
        ...request.body.display,
      };
      current.updatedAt = new Date().toISOString();
      await persistenceService.persistSettings(current);
    }
    response.json({ settings: current });
  }));

  app.post("/api/settings/feedback", (request, response) => {
    const subject = trimmedText(request.body?.subject) as FeedbackSubject;
    const message = trimmedText(request.body?.message);
    const replyEmail = trimmedText(request.body?.replyEmail);

    if (!hasText(message) || message.length < 30) {
      sendValidationError(response, "Please share at least 30 characters so we can understand the issue.");
      return;
    }

    if (hasText(replyEmail) && !emailPattern.test(replyEmail)) {
      sendValidationError(response, "Please enter a valid reply email address or leave it blank.");
      return;
    }

    const feedback = addFeedbackRecord({
      id: nextId("feedback"),
      subject: (["bug_report", "feature_request", "general_feedback", "other"].includes(subject) ? subject : "general_feedback") as FeedbackSubject,
      message,
      replyEmail: replyEmail || undefined,
      userId: getViewer().id,
      createdAt: new Date().toISOString(),
    });

    recordAudit({
      action: "feedback_submitted",
      resourceType: "feedback",
      resourceId: feedback.id,
      detail: `Submitted ${feedback.subject} feedback`,
    });

    response.status(201).json({ feedback });
  });

  app.patch("/api/notifications/:id/read", (request, response) => {
    const notification = state.notifications.find(
      (item) => item.id === request.params.id && item.userId === getViewer().id,
    );
    if (!notification) {
      response.status(404).json({ message: "Notification not found." });
      return;
    }
    notification.isRead = request.body?.isRead ?? true;
    response.json({ notification });
  });

  app.get("/api/settings/export/csv", (_request, response) => {
    if (!requireCapability(response, "export_data", "You do not have permission to export patient data.")) return;
    const csv = exportService.buildCsv(
      [
        ...state.tasks.map((task) => ({
          type: "task",
          title: task.title,
          date: task.dueDate,
          detail: task.status,
        })),
        ...state.appointments.map((appointment) => ({
          type: "appointment",
          title: appointment.doctorName,
          date: appointment.appointmentDate,
          detail: appointment.purpose,
        })),
        ...state.careJournal.map((entry) => ({
          type: "journal",
          title: entry.entryTitle,
          date: entry.date,
          detail: entry.severity,
        })),
      ],
    );
    response.setHeader("Content-Type", "text/csv");
    response.setHeader("Content-Disposition", `attachment; filename="CareCircle_Export_${new Date().toISOString().slice(0, 10)}.csv"`);
    recordAudit({
      action: "export_csv",
      resourceType: "export",
      resourceId: getViewer().id,
      detail: "Exported patient data as CSV",
    });
    response.send(csv);
  });

  app.get("/api/settings/export/documents.zip", asyncHandler(async (_request, response) => {
    if (!requireCapability(response, "export_data", "You do not have permission to export patient documents.")) return;
    const zipBuffer = await exportService.buildDocumentsZip(state.documents);
    response.setHeader("Content-Type", "application/zip");
    response.setHeader("Content-Disposition", `attachment; filename="CareCircle_Documents_${new Date().toISOString().slice(0, 10)}.zip"`);
    recordAudit({
      action: "export_documents_zip",
      resourceType: "export",
      resourceId: getViewer().id,
      detail: "Exported patient documents as ZIP",
    });
    response.send(zipBuffer);
  }));

  app.delete("/api/settings/account", asyncHandler(async (request, response) => {
    if (request.body?.confirm !== "DELETE") {
      sendValidationError(response, "Please type DELETE to confirm.");
      return;
    }
    const identity = response.locals.identity as Identity;
    const result = await deleteAccount(identity, (await authService.loadViewer(identity))!);
    if (!result.ok) {
      response.status(result.status).json({ message: result.message });
      return;
    }
    response.json({ message: "Your account and its data are deleted." });
  }));

  app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    if (error instanceof AuthError) {
      response.status(error.status).json({ message: error.message });
      return;
    }

    if (error instanceof PatientAccessError) {
      response.status(error.status).json({ code: error.code, message: error.message });
      return;
    }

    if (error instanceof AiConsentError) {
      response.status(403).json({ code: "ai_off", message: error.message });
      return;
    }

    if (error instanceof AiUnavailableError) {
      response.status(503).json({ message: error.message });
      return;
    }

    if ("type" in error && error.type === "entity.too.large") {
      response.status(413).json({ message: "That is too much text for one request." });
      return;
    }

    if (error instanceof multer.MulterError) {
      const tooBig = error.code === "LIMIT_FILE_SIZE";
      response.status(tooBig ? 413 : 400).json({
        message: tooBig ? "That file is too big. Please choose one under 20 MB." : "Please choose one file to upload.",
      });
      return;
    }

    console.error(error);

    const isJsonSyntaxError =
      error instanceof SyntaxError &&
      "body" in error;

    if (isJsonSyntaxError) {
      response.status(400).json({
        message: "Request body is not valid JSON.",
      });
      return;
    }

    response.status(500).json({
      message: "Something went wrong. Please try again in a moment.",
      ...(process.env.NODE_ENV === "production" ? {} : { detail: error.message }),
    });
  });

  return app;
};
