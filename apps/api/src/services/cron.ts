import cron from "node-cron";
import { aiService } from "./ai";
import { emailService, escapeHtml } from "./email";
import { featureFlags } from "../env";
import { getViewerById, listWorkspaces } from "../store";

export const registerCronJobs = () => {
  cron.schedule("0 18 * * 0", async () => {
    if (!featureFlags.smtpEnabled) return;
    for (const { patients: [patient] } of listWorkspaces()) {
      const caregiver = getViewerById(patient.userId);
      if (!caregiver?.notificationPreferences.weeklySummary) continue;
      try {
        const summary = await aiService.weeklySummary(patient);
        await emailService.send(caregiver.email, `Weekly care summary for ${patient.preferredName ?? patient.name}`, `<p>${escapeHtml(summary)}</p>`);
      } catch (error) {
        console.error("Weekly summary was not sent:", error instanceof Error ? error.message : "unknown error");
      }
    }
  });
};
