import {
  estimateProposalSnapshotSchema,
  proposalHash,
} from "../billing/estimate-proposals";
import { moneyToCents } from "../billing/invoice-balance";
type Row = Record<string, unknown>;
const object = (value: unknown): value is Row =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
const time = (value: unknown) =>
  value instanceof Date
    ? value.getTime()
    : typeof value === "string"
      ? new Date(value).getTime()
      : NaN;
const uuid = (value: unknown) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const text = (value: unknown, max: number) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
/** Portable historical financial evidence is checked before any restore writes. */
export function validateEstimateProposalEvidence(backup: Row) {
  const rows = (key: string): Row[] =>
    Array.isArray(backup[key]) ? backup[key].filter(object) : [];
  const map = (key: string) => new Map(rows(key).map((r) => [r.id, r]));
  const revisions = map("estimateProposalRevisions"),
    decisions = map("estimateProposalDecisions"),
    invoices = map("invoices"),
    items = map("invoiceItems"),
    clients = map("clients"),
    patients = map("patients"),
    appointments = map("appointments"),
    users = map("users"),
    services = map("services"),
    products = map("products");
  const errors: string[] = [],
    operations = new Set<unknown>(),
    versions = new Set<string>();
  for (const section of [
    "estimateProposalRevisions",
    "estimateProposalDecisions",
  ]) {
    const ids = new Set<unknown>();
    for (const row of rows(section)) {
      if (!uuid(row.id) || !uuid(row.operationId) || ids.has(row.id))
        errors.push(
          `${section} contains an invalid or duplicate row/operation identity.`,
        );
      ids.add(row.id);
    }
  }
  const latest = new Map<unknown, Row>();
  for (const row of rows("estimateProposalRevisions")) {
    const fail = (message: string) =>
      errors.push(`estimateProposalRevisions[${String(row.id)}] ${message}`);
    const invoice = invoices.get(row.invoiceId),
      client = clients.get(row.clientId),
      patient = patients.get(row.patientId),
      appointment = appointments.get(row.appointmentId),
      author = users.get(row.createdBy),
      publisher = users.get(row.publishedBy),
      previous = revisions.get(row.previousRevisionId);
    if (
      row.practiceId !== backup.practiceId ||
      !invoice ||
      invoice.practiceId !== row.practiceId ||
      invoice.clientId !== row.clientId ||
      invoice.patientId !== row.patientId ||
      invoice.appointmentId !== row.appointmentId ||
      !client ||
      client.practiceId !== row.practiceId ||
      (row.patientId != null &&
        (!patient ||
          patient.practiceId !== row.practiceId ||
          patient.clientId !== row.clientId)) ||
      (row.appointmentId != null &&
        (!appointment ||
          appointment.practiceId !== row.practiceId ||
          appointment.clientId !== row.clientId ||
          appointment.patientId !== row.patientId))
    )
      fail("source identity is missing or inconsistent.");
    if (
      !author ||
      author.practiceId !== row.practiceId ||
      !text(row.authorName, 300) ||
      !Number.isFinite(time(row.createdAt))
    )
      fail("author attribution is incomplete.");
    const version = Number(row.version),
      versionKey = `${row.invoiceId}:${version}`;
    if (
      !Number.isInteger(version) ||
      version < 1 ||
      versions.has(versionKey) ||
      operations.has(row.operationId)
    )
      fail("version or operation identity is duplicated or invalid.");
    versions.add(versionKey);
    operations.add(row.operationId);
    if (
      row.previousRevisionId == null
        ? version !== 1
        : !previous ||
          previous.practiceId !== row.practiceId ||
          previous.invoiceId !== row.invoiceId ||
          previous.clientId !== row.clientId ||
          previous.patientId !== row.patientId ||
          previous.appointmentId !== row.appointmentId ||
          Number(previous.version) + 1 !== version ||
          time(previous.createdAt) > time(row.createdAt)
    )
      fail("version lineage is invalid.");
    if (
      row.publishedAt == null
        ? row.publishedBy != null
        : !publisher ||
          publisher.practiceId !== row.practiceId ||
          !Number.isFinite(time(row.publishedAt)) ||
          time(row.publishedAt) < time(row.createdAt)
    )
      fail("publication attribution is invalid.");
    const parsed = estimateProposalSnapshotSchema.safeParse(row.snapshot);
    if (!parsed.success) {
      fail("snapshot is malformed.");
      continue;
    }
    const s = parsed.data;
    if (
      proposalHash(s) !== row.contentHash ||
      s.invoiceId !== row.invoiceId ||
      s.clientId !== row.clientId ||
      s.patientId !== row.patientId ||
      s.appointmentId !== row.appointmentId
    )
      fail("snapshot hash or identity differs.");
    if (
      previous &&
      object(previous.snapshot) &&
      (previous.snapshot.currency !== s.currency ||
        previous.snapshot.country !== s.country)
    )
      fail("currency changed within an existing proposal.");
    for (const line of s.items) {
      const original = items.get(line.id);
      if (line.itemId) {
        const catalog = (line.itemType === "product" ? products : services).get(
          line.itemId,
        );
        if (!catalog || catalog.practiceId !== row.practiceId)
          fail(
            "snapshot catalog reference is missing or belongs to another practice.",
          );
      }

      if (
        !original ||
        original.invoiceId !== row.invoiceId ||
        original.description !== line.description ||
        Number(original.quantity) !== line.quantity ||
        moneyToCents(original.unitPrice as string) !==
          moneyToCents(line.unitPrice) ||
        moneyToCents(original.total as string) !== moneyToCents(line.total) ||
        original.taxable !== line.taxable ||
        original.itemType !== line.itemType ||
        (original.itemId ?? null) !== line.itemId ||
        original.sourcePrescriptionId != null ||
        original.sourceDispenseChargeId != null
      )
        fail("snapshot line differs from its retained original invoice line.");
    }
    if (
      !latest.has(row.invoiceId) ||
      Number(latest.get(row.invoiceId)!.version) < version
    )
      latest.set(row.invoiceId, row);
  }
  operations.clear();
  const decided = new Set<unknown>();
  for (const row of rows("estimateProposalDecisions")) {
    const fail = (message: string) =>
        errors.push(`estimateProposalDecisions[${String(row.id)}] ${message}`),
      revision = revisions.get(row.revisionId),
      recorder = users.get(row.recordedBy);
    if (
      row.practiceId !== backup.practiceId ||
      !revision ||
      revision.practiceId !== row.practiceId ||
      revision.invoiceId !== row.invoiceId ||
      revision.clientId !== row.clientId ||
      revision.contentHash !== row.contentHash ||
      revision.publishedAt == null
    )
      fail("response does not match a published proposal.");
    if (
      !["accepted", "declined"].includes(String(row.decision)) ||
      !text(row.ownerName, 600) ||
      !Number.isFinite(time(row.decidedAt)) ||
      !Number.isFinite(time(row.recordedAt)) ||
      time(row.decidedAt) > time(row.recordedAt) ||
      (revision && time(row.decidedAt) < time(revision.createdAt)) ||
      decided.has(row.revisionId) ||
      operations.has(row.operationId)
    )
      fail("decision attribution or uniqueness is invalid.");
    if (row.source === "owner_portal") {
      if (
        row.recordedBy != null ||
        row.recorderName != null ||
        row.channel !== "portal" ||
        !uuid(row.portalSessionId) ||
        (revision && time(row.decidedAt) < time(revision.publishedAt))
      )
        fail("owner portal attribution is invalid.");
    } else if (row.source === "staff_recorded") {
      if (
        !recorder ||
        recorder.practiceId !== row.practiceId ||
        !text(row.recorderName, 300) ||
        row.portalSessionId != null ||
        !["in_person", "phone", "email", "portal"].includes(String(row.channel))
      )
        fail("staff-recorded attribution is invalid.");
    } else fail("decision source is invalid.");
    if (
      row.note != null &&
      (typeof row.note !== "string" || row.note.length > 2000)
    )
      fail("decision note exceeds its limit.");
    decided.add(row.revisionId);
    operations.add(row.operationId);
  }
  for (const invoice of rows("invoices")) {
    const revision = revisions.get(invoice.acceptedEstimateRevisionId),
      decision = decisions.get(invoice.acceptedEstimateDecisionId);
    if (
      invoice.acceptedEstimateRevisionId != null ||
      invoice.acceptedEstimateDecisionId != null
    ) {
      if (
        !revision ||
        !decision ||
        invoice.isEstimate ||
        revision.invoiceId !== invoice.id ||
        decision.invoiceId !== invoice.id ||
        decision.revisionId !== revision.id ||
        decision.decision !== "accepted" ||
        latest.get(invoice.id)?.id !== revision.id
      )
        errors.push(
          `invoices[${String(invoice.id)}] accepted proposal links are inconsistent.`,
        );
    }
    const current = latest.get(invoice.id);
    if (invoice.isEstimate && current && object(current.snapshot)) {
      const activeIds = rows("invoiceItems")
        .filter(
          (item) => item.invoiceId === invoice.id && item.deletedAt == null,
        )
        .map((item) => item.id)
        .sort();
      const frozenIds = Array.isArray(current.snapshot.items)
        ? current.snapshot.items
            .filter(object)
            .map((item) => item.id)
            .sort()
        : [];
      if (JSON.stringify(activeIds) !== JSON.stringify(frozenIds))
        errors.push(
          `invoices[${String(invoice.id)}] active estimate lines differ from its latest revision.`,
        );

      for (const key of ["subtotal", "tax", "total"]) {
        if (
          moneyToCents(invoice[key] as string) !==
          moneyToCents(current.snapshot[key] as string)
        )
          errors.push(
            `invoices[${String(invoice.id)}] current estimate totals differ from its latest revision.`,
          );
      }
      if ((invoice.dueDate ?? null) !== current.snapshot.validUntil)
        errors.push(
          `invoices[${String(invoice.id)}] current validity differs from its latest revision.`,
        );
    }
  }
  return errors;
}
