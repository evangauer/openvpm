import { ownerDocumentsRouter } from "./owner-documents";
import { estimateProposalsRouter } from "./estimate-proposals";
import { ownerRequestsRouter } from "./owner-requests";
import { offlineFieldRouter } from "./offline-field";
import { labReportsRouter } from "./lab-reports";
import { createRouter } from "../trpc";
import { authRouter } from "./auth";
import { clientsRouter } from "./clients";
import { patientsRouter } from "./patients";
import { appointmentsRouter } from "./appointments";
import { recentClinicalItemsRouter } from "./recent-clinical-items";
import { recordsRouter } from "./records";
import { patientNotesRouter } from "./patient-notes";
import { offlineRouter } from "./offline";
import { billingRouter } from "./billing";
import { dashboardRouter } from "./dashboard";
import { whiteboardRouter } from "./whiteboard";
import { reportsRouter } from "./reports";
import { portalRouter } from "./portal";
import { settingsRouter } from "./settings";
import { communicationsRouter } from "./communications";
import { inventoryRouter } from "./inventory";
import { dataRouter } from "./data";
import { aiRouter } from "./ai";
import { webhooksRouter } from "./webhooks";
import { notificationsRouter } from "./notifications";
import { encountersRouter } from "./encounters";
import { templatesRouter } from "./templates";
import { controlledSubstancesRouter } from "./controlled-substances";
import { insuranceRouter } from "./insurance";
import { apiKeysRouter } from "./api-keys";
import { dosingRouter } from "./dosing";
import { vitalsRouter } from "./vitals";
import { agentRouter } from "./agent";
import { scribeRouter } from "./scribe";
import { treatmentPlansRouter } from "./treatment-plans";
import { wellnessRouter } from "./wellness";
import { waitlistRouter } from "./waitlist";
import { subscriptionRouter } from "./subscription";
import { adminRouter } from "./admin";
import { platformActivityRouter } from "./platform-activity";
import { usageBillingAdminRouter } from "./usage-billing-admin";
import { telemetryRouter } from "./telemetry";
import { messagingRouter } from "./messaging";
import { bookingRouter } from "./booking";
import { careRemindersRouter } from "./care-reminders";
import { migrationArchiveRouter } from "./migration-archive";
import { visitTreatmentPlansRouter } from "./visit-treatment-plans";

export const appRouter = createRouter({
  auth: authRouter,
  clients: clientsRouter,
  patients: patientsRouter,
  appointments: appointmentsRouter,
  recentClinicalItems: recentClinicalItemsRouter,
  records: recordsRouter,
  labReports: labReportsRouter,
  patientNotes: patientNotesRouter,
  offline: offlineRouter,
  offlineField: offlineFieldRouter,
  billing: billingRouter,
  dashboard: dashboardRouter,
  whiteboard: whiteboardRouter,
  reports: reportsRouter,
  portal: portalRouter,
  ownerRequests: ownerRequestsRouter,
  ownerDocuments: ownerDocumentsRouter,
  estimateProposals: estimateProposalsRouter,
  settings: settingsRouter,
  communications: communicationsRouter,
  inventory: inventoryRouter,
  data: dataRouter,
  ai: aiRouter,
  webhooks: webhooksRouter,
  notifications: notificationsRouter,
  encounters: encountersRouter,
  templates: templatesRouter,
  controlledSubstances: controlledSubstancesRouter,
  insurance: insuranceRouter,
  apiKeys: apiKeysRouter,
  dosing: dosingRouter,
  vitals: vitalsRouter,
  agent: agentRouter,
  scribe: scribeRouter,
  treatmentPlans: treatmentPlansRouter,
  wellness: wellnessRouter,
  waitlist: waitlistRouter,
  subscription: subscriptionRouter,
  admin: adminRouter,
  platformActivity: platformActivityRouter,
  usageBillingAdmin: usageBillingAdminRouter,
  telemetry: telemetryRouter,
  messaging: messagingRouter,
  booking: bookingRouter,
  careReminders: careRemindersRouter,
  migrationArchive: migrationArchiveRouter,
  visitTreatmentPlans: visitTreatmentPlansRouter,
});

export type AppRouter = typeof appRouter;
