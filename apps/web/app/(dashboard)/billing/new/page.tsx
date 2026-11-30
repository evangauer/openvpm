"use client";

import {
  useUnsavedChangesGuard,
  leaveGuardedPage,
} from "@/lib/use-unsaved-changes-guard";
import { browserUuid } from "@/lib/browser-uuid";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/routers/_app";
type SavedInvoice = inferRouterOutputs<AppRouter>["billing"]["getInvoice"];

import { quantityLineTotalCents } from "@/lib/quantity";

import {
  Suspense,
  useEffect,
  useState,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { isUuid } from "@/lib/compat/shared/validation";
import { useSession } from "next-auth/react";
import { Plus, Trash2, ArrowLeft, Loader2, FileText } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/common/empty-state";
import { toast } from "sonner";
import { ServicePicker } from "@/components/billing/service-picker";
import { formatDateInputForTimeZone } from "@/lib/date-input";
import { formatCurrency } from "@/lib/locale/format";
import {
  CLIENT_SEARCH_MAX_LENGTH,
  isClientSearchInputValid,
} from "@/lib/clients/policy";
import {
  BILLING_INVOICE_LINE_DESCRIPTION_MAX_LENGTH,
  BILLING_INVOICE_LINE_QUANTITY_MAX,
  BILLING_INVOICE_LINE_QUANTITY_MIN,
  BILLING_INVOICE_MAX_ITEMS,
  BILLING_UNIT_PRICE_MAX,
  isBillingCurrencyAmountInputValid,
  isBillingInvoiceLineQuantityValid,
  isBillingInvoiceLineTotalValid,
  isBillingInvoiceSubtotalValid,
} from "@/lib/billing/policy";
import { centsToMoney, moneyToCents } from "@/lib/billing/invoice-balance";
import { tryCalculateInvoiceTaxTotals } from "@/lib/billing/invoice-tax";

interface LineItem {
  id: string;
  description: string;
  quantity: number;
  unitPrice: string;
  itemType: "service" | "product";
  itemId?: string;
  taxable: boolean;
}

function canManageBillingRole(role?: string | null): boolean {
  return role === "admin" || role === "front_desk";
}

function InlineQueryMessage({
  kind,
  children,
}: {
  kind: "error" | "loading" | "muted";
  children: ReactNode;
}) {
  return (
    <div
      className={
        kind === "error"
          ? "rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
          : "flex items-center gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-sm text-muted-foreground"
      }
    >
      {kind === "loading" ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      ) : null}
      {children}
    </div>
  );
}

function addDateInputDays(dateInput: string, days: number): string {
  const [year, month, day] = dateInput.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(
    2,
    "0",
  )}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function defaultDueDate(timeZone?: string | null): string {
  const today = formatDateInputForTimeZone(new Date(), timeZone);
  return addDateInputDays(today, 30);
}

export default function NewInvoicePage() {
  const router = useRouter();
  const { data: session, status } = useSession();

  if (status === "loading") {
    return (
      <div className="mx-auto max-w-3xl">
        <InlineQueryMessage kind="loading">
          Checking billing access...
        </InlineQueryMessage>
      </div>
    );
  }

  if (!canManageBillingRole(session?.user?.role)) {
    return (
      <div className="mx-auto max-w-3xl">
        <Button
          variant="ghost"
          size="sm"
          className="mb-4"
          onClick={() => router.push("/billing")}
        >
          <ArrowLeft className="mr-1 h-4 w-4" />
          Back to Billing
        </Button>
        <EmptyState
          icon={FileText}
          title="Billing actions are read-only"
          description="Only admins and front desk staff can create invoices or estimates."
          action={{
            label: "Back to Billing",
            onClick: () => router.push("/billing"),
          }}
        />
      </div>
    );
  }

  return (
    <Suspense
      fallback={
        <InlineQueryMessage kind="loading">
          Loading invoice...
        </InlineQueryMessage>
      }
    >
      <PatientInvoiceContext />
    </Suspense>
  );
}

// A failed refresh must not erase a draft that was initialized from valid data.
// Access and identity failures still remove the editor immediately.
function isTransientRefreshError(error: { data?: { code?: string } | null }) {
  return error.data?.code === undefined || [
    "INTERNAL_SERVER_ERROR", "TIMEOUT", "BAD_GATEWAY", "SERVICE_UNAVAILABLE",
    "GATEWAY_TIMEOUT", "TOO_MANY_REQUESTS",
  ].includes(error.data.code);
}

function PatientInvoiceContext() {
  const searchParams = useSearchParams();
  const estimateId = searchParams.get("estimateId");
  const patientId = searchParams.get("patientId");
  const validPatientId = isUuid(patientId ?? "");
  const patient = trpc.patients.getById.useQuery(
    { id: patientId ?? "" },
    { enabled: Boolean(patientId) && validPatientId },
  );
  if (estimateId !== null)
    return <SavedEstimateContext estimateId={estimateId} />;
  if (patientId === null) return <NewInvoiceForm />;
  if (!validPatientId)
    return (
      <InlineQueryMessage kind="error">
        The patient link is invalid. Open the patient chart and try again.
      </InlineQueryMessage>
    );
  if (patient.isLoading)
    return (
      <InlineQueryMessage kind="loading">
        Loading patient and owner...
      </InlineQueryMessage>
    );
  if (
    (patient.error && !isTransientRefreshError(patient.error)) ||
    !patient.data?.clientId ||
    !patient.data.clientFirstName ||
    !patient.data.clientLastName
  ) {
    return (
      <InlineQueryMessage kind="error">
        Unable to load this patient's owner. Open the patient chart and check
        the owner before creating an invoice.{" "}
        <Button variant="outline" onClick={() => void patient.refetch()}>
          Retry
        </Button>
      </InlineQueryMessage>
    );
  }
  return (
    <>
      {patient.error && <InlineQueryMessage kind="error">Patient details could not be refreshed. Your draft is retained. <Button onClick={() => void patient.refetch()}>Retry refresh</Button></InlineQueryMessage>}
    <NewInvoiceForm
      key={patient.data.id}
      initialPatientId={patient.data.id}
      initialClient={{
        id: patient.data.clientId,
        firstName: patient.data.clientFirstName,
        lastName: patient.data.clientLastName,
      }}
    />
    </>
  );
}

function SavedEstimateContext({ estimateId }: { estimateId: string }) {
  const valid = isUuid(estimateId);
  const query = trpc.billing.getInvoice.useQuery(
    { id: estimateId },
    { enabled: valid, refetchOnWindowFocus: false },
  );
  if (!valid)
    return (
      <InlineQueryMessage kind="error">
        This estimate link is invalid.
      </InlineQueryMessage>
    );
  if (query.isLoading)
    return (
      <InlineQueryMessage kind="loading">
        Loading saved proposal…
      </InlineQueryMessage>
    );
  if ((query.error && !isTransientRefreshError(query.error)) || !query.data)
    return (
      <InlineQueryMessage kind="error">
        Unable to load this estimate.{" "}
        <Button onClick={() => void query.refetch()}>Retry</Button>
      </InlineQueryMessage>
    );
  if (!query.data.isEstimate)
    return (
      <InlineQueryMessage kind="error">
        This proposal has already been converted to an invoice. Open its billing
        record to make invoice changes.
      </InlineQueryMessage>
    );
  return (
    <>
      {query.error && <InlineQueryMessage kind="error">Proposal details could not be refreshed. Your draft is retained. <Button onClick={() => void query.refetch()}>Retry refresh</Button></InlineQueryMessage>}
    <NewInvoiceForm
      key={estimateId}
      initialInvoice={query.data}
      initialPatientId={query.data.patientId ?? ""}
      initialClient={{
        id: query.data.clientId,
        firstName: query.data.clientFirstName ?? "",
        lastName: query.data.clientLastName ?? "",
      }}
    />
    </>
  );
}

function NewInvoiceForm({
  initialPatientId = "",
  initialClient = null,
  initialInvoice: loadedInvoice,
}: {
  initialInvoice?: SavedInvoice;
  initialPatientId?: string;
  initialClient?: { id: string; firstName: string; lastName: string } | null;
}) {
  const router = useRouter();

  const searchParams = useSearchParams();
  const [initialInvoice] = useState(loadedInvoice);
  const [saved, setSaved] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Client search
  const [clientSearch, setClientSearch] = useState("");
  const [selectedClient, setSelectedClient] = useState<{
    id: string;
    firstName: string;
    lastName: string;
  } | null>(initialClient);

  // Patient
  const [selectedPatientId, setSelectedPatientId] =
    useState<string>(initialPatientId);

  // Line items
  const [initialItems] = useState<LineItem[]>(
    () =>
      initialInvoice?.items.map((item) => ({
        id: item.id,
        description: item.description,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        itemType: item.itemType,
        itemId: item.itemId ?? undefined,
        taxable: item.taxable,
      })) ?? [],
  );
  const [items, setItems] = useState<LineItem[]>(initialItems);
  const saveOperation = useRef<{ fingerprint: string; id: string } | null>(
    null,
  );
  const [selectedServiceId, setSelectedServiceId] = useState("");
  const [itemDescription, setItemDescription] = useState("");
  const [itemQuantity, setItemQuantity] = useState(1);
  const [itemUnitPrice, setItemUnitPrice] = useState("");

  // Estimate toggle
  const [isEstimate, setIsEstimate] = useState(
    Boolean(initialInvoice) || searchParams.get("estimate") === "true",
  );

  // Due date
  const [dueDate, setDueDate] = useState(initialInvoice?.dueDate ?? "");
  const [dueDateTouched, setDueDateTouched] = useState(false);
  const trimmedClientSearch = clientSearch.trim();
  const canSearchClients = isClientSearchInputValid(clientSearch);

  const dirty =
    !saved &&
    (selectedClient?.id !== initialClient?.id ||
      selectedPatientId !== initialPatientId ||
      clientSearch.length > 0 ||
      selectedServiceId.length > 0 ||
      itemQuantity !== 1 ||
      JSON.stringify(items) !== JSON.stringify(initialItems) ||
      itemDescription.length > 0 ||
      itemUnitPrice.length > 0 ||
      (initialInvoice
        ? dueDate !== (initialInvoice.dueDate ?? "")
        : dueDateTouched));
  useUnsavedChangesGuard(
    dirty,
    "Discard this unsaved invoice or estimate and leave?",
  );
  function leaveComposer() {
    if (
      !dirty ||
      window.confirm("Discard this unsaved invoice or estimate and leave?")
    )
      leaveGuardedPage("/billing");
  }

  // Queries
  const clientResults = trpc.clients.search.useQuery(
    { query: trimmedClientSearch },
    { enabled: canSearchClients },
  );
  const clientResultsMissing =
    canSearchClients &&
    !selectedClient &&
    !clientResults.isLoading &&
    !clientResults.error &&
    !clientResults.data;
  const clientOptions =
    clientResults.data && !clientResults.error && !clientResultsMissing
      ? clientResults.data
      : [];

  const patientResults = trpc.billing.patientsByClient.useQuery(
    { clientId: selectedClient?.id ?? "" },
    { enabled: !!selectedClient },
  );
  const patientResultsMissing =
    Boolean(selectedClient) &&
    !patientResults.isLoading &&
    !patientResults.error &&
    !patientResults.data;
  const patientOptions =
    patientResults.data && !patientResults.error && !patientResultsMissing
      ? patientResults.data
      : [];

  const servicesQuery = trpc.billing.listServices.useQuery();
  const servicesMissing =
    !servicesQuery.isLoading && !servicesQuery.error && !servicesQuery.data;
  const serviceOptions =
    servicesQuery.data && !servicesQuery.error && !servicesMissing
      ? servicesQuery.data
      : [];
  const taxConfigQuery = trpc.billing.getTaxConfig.useQuery();
  const taxConfig = taxConfigQuery.data;
  const taxConfigMissing =
    !taxConfigQuery.isLoading && !taxConfigQuery.error && !taxConfig;
  const taxConfigReady = taxConfig !== undefined && !taxConfigQuery.error;

  useEffect(() => {
    if (!initialInvoice && !dueDateTouched && taxConfigReady && taxConfig) {
      setDueDate(defaultDueDate(taxConfig.timezone));
    }
  }, [initialInvoice, dueDateTouched, taxConfig, taxConfigReady]);

  // Mutation
  const utils = trpc.useUtils();
  const createInvoice = trpc.billing.createInvoice.useMutation({
    onSuccess: (invoice, submitted) => {
      void utils.billing.listInvoices.invalidate();
      // Mutations can finish after confirmed navigation unmounts this composer.
      // Never let that response redirect the next page or clear its draft guard.
      if (!mounted.current) return;
      setSaved(true);
      toast.success(submitted.isEstimate ? "Estimate created" : "Invoice created");
      leaveGuardedPage(
        submitted.isEstimate ? `/billing/estimates/${invoice.id}` : "/billing",
      );
    },
    onError: (err) => {
      if (mounted.current) toast.error(err.message);
    },
  });

  const updateEstimate = trpc.billing.updateEstimate.useMutation({
    onSuccess: (result) => {
      void utils.billing.invalidate();
      void utils.estimateProposals.invalidate();
      if (!mounted.current) return;
      setSaved(true);
      toast.success(
        `Proposal version ${result.revision.version} saved. Review before sharing.`,
      );
      leaveGuardedPage(`/billing/estimates/${result.invoiceId}`);
    },
    onError: (error) => { if (mounted.current) toast.error(error.message); },
  });

  const saving = createInvoice.isPending || updateEstimate.isPending;

  // Calculations — preview only; the server recomputes tax authoritatively
  // from the practice's configured (region-aware) rate.
  const taxPercent =
    taxConfigReady && taxConfig ? taxConfig.taxRatePercent : "0.00";
  const currency = initialInvoice?.currency??(taxConfigReady && taxConfig ? taxConfig.currency : "usd");
  const country = initialInvoice?.country??(taxConfigReady && taxConfig ? taxConfig.country : "US");
  const fmt = (v: number | string | null | undefined) =>
    formatCurrency(v, currency, country);
  const previewTotals = useMemo(
    () =>
      tryCalculateInvoiceTaxTotals(
        items.map((item) => ({
          lineTotalCents: quantityLineTotalCents(
            moneyToCents(item.unitPrice || "0"),
            item.quantity,
          ),
          taxable: item.taxable,
        })),
        taxPercent,
      ),
    [items, taxPercent],
  );
  const untouchedSaved = initialInvoice && !dirty;
  const subtotal = untouchedSaved
    ? initialInvoice.subtotal
    : centsToMoney(previewTotals?.subtotalCents ?? 0);
  const tax = untouchedSaved
    ? initialInvoice.tax
    : centsToMoney(previewTotals?.taxCents ?? 0);
  const total = untouchedSaved
    ? initialInvoice.total
    : centsToMoney(previewTotals?.totalCents ?? 0);
  const trimmedItemDescription = itemDescription.trim();
  const isDraftLineItemValid =
    trimmedItemDescription.length > 0 &&
    trimmedItemDescription.length <=
      BILLING_INVOICE_LINE_DESCRIPTION_MAX_LENGTH &&
    isBillingInvoiceLineQuantityValid(itemQuantity) &&
    isBillingCurrencyAmountInputValid(itemUnitPrice) &&
    isBillingInvoiceLineTotalValid(itemUnitPrice, itemQuantity);
  const canAddItem =
    isDraftLineItemValid &&
    items.length < BILLING_INVOICE_MAX_ITEMS &&
    !servicesQuery.isLoading &&
    !servicesQuery.error &&
    !servicesMissing;
  const hasPendingLine = selectedServiceId.length > 0 || itemDescription.length > 0 || itemUnitPrice.length > 0 || itemQuantity !== 1;
  const canSubmitInvoice =
    !hasPendingLine &&
    Boolean(selectedClient) &&
    (Boolean(initialInvoice) || dueDate.trim().length > 0) &&
    items.length > 0 &&
    items.length <= BILLING_INVOICE_MAX_ITEMS &&
    isBillingInvoiceSubtotalValid(items) &&
    Boolean(previewTotals) &&
    items.every(
      (item) =>
        isBillingInvoiceLineQuantityValid(item.quantity) &&
        isBillingCurrencyAmountInputValid(item.unitPrice) &&
        isBillingInvoiceLineTotalValid(item.unitPrice, item.quantity) &&
        item.description.trim().length > 0,
    ) &&
    (!initialInvoice || dirty) &&
    !updateEstimate.isPending &&
    !createInvoice.isPending;

  function handleServiceSelect(serviceId: string) {
    if (saving) return;
    setSelectedServiceId(serviceId);
    const service = serviceOptions.find((s) => s.id === serviceId);
    if (service) {
      setItemDescription(service.name);
      setItemUnitPrice(service.defaultPrice);
    }
  }

  function handleAddItem() {
    if (saving || !canAddItem) return;
    const service = serviceOptions.find((s) => s.id === selectedServiceId);
    setItems((prev) => [
      ...prev,
      {
        id: browserUuid(),
        description: trimmedItemDescription,
        quantity: itemQuantity,
        unitPrice: itemUnitPrice.trim(),
        itemType: "service",
        itemId: service?.id,
        taxable: service?.taxable ?? true,
      },
    ]);
    setSelectedServiceId("");
    setItemDescription("");
    setItemQuantity(1);
    setItemUnitPrice("");
  }

  function handleRemoveItem(id: string) {
    if (saving) return;
    setItems((prev) => prev.filter((item) => item.id !== id));
  }

  function handleSubmit() {
    if (!canSubmitInvoice || !selectedClient) return;
    if (initialInvoice) {
      const payload = {
        id: initialInvoice.id,
        expectedUpdatedAt: new Date(initialInvoice.updatedAt),
        dueDate: dueDate || null,
        items: items.map((item) => ({
          description: item.description.trim(),
          quantity: item.quantity,
          unitPrice: item.unitPrice.trim(),
          itemType: item.itemType,
          itemId: item.itemId,
        })),
      };
      const fingerprint = JSON.stringify(payload);
      if (saveOperation.current?.fingerprint !== fingerprint)
        saveOperation.current = { fingerprint, id: browserUuid() };
      updateEstimate.mutate({
        ...payload,
        operationId: saveOperation.current.id,
      });
      return;
    }
    createInvoice.mutate({
      clientId: selectedClient.id,
      patientId: selectedPatientId || undefined,
      items: items.map((item) => ({
        description: item.description.trim(),
        quantity: item.quantity,
        unitPrice: item.unitPrice.trim(),
        itemType: item.itemType,
        itemId: item.itemId,
      })),
      dueDate: dueDate || undefined,
      isEstimate,
    });
  }

  return (
    <fieldset disabled={saving} aria-busy={saving} className="mx-auto min-w-0 max-w-3xl">
      <Button
        variant="ghost"
        size="sm"
        className="mb-4"
        onClick={leaveComposer}
      >
        <ArrowLeft className="mr-1 h-4 w-4" />
        Back to Billing
      </Button>

      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-heading text-xl font-semibold">
            {initialInvoice
              ? "Edit saved estimate"
              : isEstimate
                ? "New Estimate"
                : "New Invoice"}
          </h2>
          <p className="text-sm text-muted-foreground">
            {isEstimate
              ? initialInvoice
                ? "Save a new proposal version. Previous versions and owner responses remain in its history; amendments require fresh acceptance."
                : "Create a proposal to review with the owner before conversion to an invoice."
              : "Create a new invoice for a client."}
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm cursor-pointer">
          <input
            type="checkbox"
            checked={isEstimate}
            disabled={Boolean(initialInvoice)}
            onChange={(e) => setIsEstimate(e.target.checked)}
            className="rounded border-gray-300"
          />
          <span className="font-medium">Estimate</span>
        </label>
      </div>

      {/* Client Search */}
      <div className="mt-6 space-y-4">
        <div>
          <label className="block text-sm font-medium mb-1">Client *</label>
          {selectedClient ? (
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">
                {selectedClient.firstName} {selectedClient.lastName}
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={Boolean(initialInvoice)}
                onClick={() => {
                  setSelectedClient(null);
                  setSelectedPatientId("");
                  setClientSearch("");
                }}
              >
                Change
              </Button>
            </div>
          ) : (
            <div className="relative">
              <Input
                placeholder="Search clients..."
                value={clientSearch}
                maxLength={CLIENT_SEARCH_MAX_LENGTH}
                onChange={(e) => setClientSearch(e.target.value)}
              />
              {canSearchClients &&
                (clientResults.isLoading ||
                  clientResults.error ||
                  clientResultsMissing ||
                  clientResults.data) && (
                  <div className="absolute z-10 mt-1 w-full rounded-md border border-border bg-background shadow-lg">
                    {clientResults.error || clientResultsMissing ? (
                      <div className="px-4 py-3 text-sm text-destructive">
                        {clientResults.error?.message ??
                          "Unable to search clients. Please retry."}
                      </div>
                    ) : clientResults.isLoading ? (
                      <div className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Searching clients...
                      </div>
                    ) : clientOptions.length === 0 ? (
                      <div className="px-4 py-3 text-sm text-muted-foreground">
                        No clients found
                      </div>
                    ) : (
                      clientOptions.map((client) => (
                        <button
                          key={client.id}
                          type="button"
                          className="w-full px-4 py-2 text-left text-sm hover:bg-muted/50 transition-colors"
                          onClick={() => {
                            setSelectedClient({
                              id: client.id,
                              firstName: client.firstName,
                              lastName: client.lastName,
                            });
                            setClientSearch("");
                          }}
                        >
                          <span className="font-medium">
                            {client.firstName} {client.lastName}
                          </span>
                          {client.email && (
                            <span className="ml-2 text-muted-foreground">
                              {client.email}
                            </span>
                          )}
                        </button>
                      ))
                    )}
                  </div>
                )}
            </div>
          )}
        </div>

        {/* Patient Select */}
        {selectedClient && (
          <div>
            <label
              htmlFor="invoice-patient"
              className="block text-sm font-medium mb-1"
            >
              Patient (optional)
            </label>
            <select
              id="invoice-patient"
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              value={selectedPatientId}
              disabled={Boolean(initialInvoice)}
              onChange={(e) => setSelectedPatientId(e.target.value)}
            >
              <option value="">-- No patient --</option>
              {patientOptions.map((patient) => (
                <option key={patient.id} value={patient.id}>
                  {patient.name} ({patient.species})
                </option>
              ))}
            </select>
            {patientResults.error || patientResultsMissing ? (
              <InlineQueryMessage kind="error">
                {patientResults.error
                  ? `Unable to load client patients. ${patientResults.error.message}`
                  : "Unable to load client patients. Please retry."}
              </InlineQueryMessage>
            ) : patientResults.isLoading ? (
              <div className="mt-2">
                <InlineQueryMessage kind="loading">
                  Loading client patients...
                </InlineQueryMessage>
              </div>
            ) : null}
          </div>
        )}

        {/* Add Line Item */}
        <div>
          <label className="block text-sm font-medium mb-1">Line Items</label>
          <div className="rounded-lg border border-border p-4 space-y-3">
            {servicesQuery.error || servicesMissing ? (
              <InlineQueryMessage kind="error">
                {servicesQuery.error
                  ? `Unable to load billing services. ${servicesQuery.error.message}`
                  : "Unable to load billing services. Please retry."}
              </InlineQueryMessage>
            ) : servicesQuery.isLoading ? (
              <InlineQueryMessage kind="loading">
                Loading billing services...
              </InlineQueryMessage>
            ) : null}
            <div className="grid grid-cols-2 items-end gap-3 lg:grid-cols-12 lg:gap-2">
              <div className="col-span-2 min-w-0 lg:col-span-4">
                <ServicePicker
                  services={serviceOptions}
                  value={selectedServiceId}
                  onSelect={handleServiceSelect}
                  disabled={
                    saving || servicesQuery.isLoading ||
                    !!servicesQuery.error ||
                    servicesMissing
                  }
                />
              </div>
              <div className="col-span-2 min-w-0 lg:col-span-3">
                <label
                  htmlFor="invoice-item-description"
                  className="mb-1 block text-xs font-medium text-muted-foreground"
                >
                  Description
                </label>
                <Input
                  id="invoice-item-description"
                  placeholder="Description"
                  value={itemDescription}
                  maxLength={BILLING_INVOICE_LINE_DESCRIPTION_MAX_LENGTH}
                  onChange={(e) => setItemDescription(e.target.value)}
                />
              </div>
              <div className="min-w-0">
                <label
                  htmlFor="invoice-item-quantity"
                  className="mb-1 block text-xs font-medium text-muted-foreground"
                >
                  Qty
                </label>
                <Input
                  id="invoice-item-quantity"
                  aria-label="Quantity"
                  type="number"
                  min={BILLING_INVOICE_LINE_QUANTITY_MIN}
                  max={BILLING_INVOICE_LINE_QUANTITY_MAX}
                  step="0.001"
                  placeholder="Qty"
                  value={itemQuantity}
                  onChange={(e) => setItemQuantity(Number(e.target.value))}
                />
              </div>
              <div className="min-w-0 lg:col-span-2">
                <label
                  htmlFor="invoice-item-unit-price"
                  className="mb-1 block text-xs font-medium text-muted-foreground"
                >
                  Unit price
                </label>
                <Input
                  id="invoice-item-unit-price"
                  type="number"
                  step="0.01"
                  min={0}
                  max={BILLING_UNIT_PRICE_MAX}
                  placeholder="Unit Price"
                  value={itemUnitPrice}
                  onChange={(e) => setItemUnitPrice(e.target.value)}
                />
              </div>
              <div className="col-span-2">
                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  onClick={handleAddItem}
                  disabled={!canAddItem}
                >
                  <Plus className="mr-1 h-4 w-4" />
                  Add
                </Button>
              </div>
            </div>

            {hasPendingLine ? <div className="mt-3 flex flex-wrap items-center gap-3 text-sm" role="status"><p>Add this line to the proposal or discard it before saving.</p><Button type="button" variant="ghost" onClick={()=>{setSelectedServiceId("");setItemDescription("");setItemQuantity(1);setItemUnitPrice("");}}>Discard unadded line</Button></div> : null}
            {/* Item list */}
            {items.length > 0 && (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="py-2 text-left font-medium text-muted-foreground">
                        Description
                      </th>
                      <th className="px-2 py-2 text-right font-medium text-muted-foreground whitespace-nowrap">
                        Qty
                      </th>
                      <th className="px-2 py-2 text-right font-medium text-muted-foreground whitespace-nowrap">
                        Unit Price
                      </th>
                      <th className="px-2 py-2 text-right font-medium text-muted-foreground whitespace-nowrap">
                        Total
                      </th>
                      <th className="py-2 w-10" />
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => (
                      <tr
                        key={item.id}
                        className="border-b border-border/50 last:border-0"
                      >
                        <td className="py-2">
                          <Input
                            aria-label={`Description for line ${items.indexOf(item) + 1}`}
                            value={item.description}
                            maxLength={
                              BILLING_INVOICE_LINE_DESCRIPTION_MAX_LENGTH
                            }
                            onChange={(event) =>
                              setItems((rows) =>
                                rows.map((row) =>
                                  row.id === item.id
                                    ? {
                                        ...row,
                                        description: event.target.value,
                                      }
                                    : row,
                                ),
                              )
                            }
                          />
                          <span className="ml-2 text-xs text-muted-foreground">
                            {item.taxable ? "Taxable" : "Not taxable"}
                          </span>
                        </td>
                        <td className="px-2 py-2 text-right tabular-nums whitespace-nowrap">
                          <Input
                            className="min-h-11 w-24"
                            aria-label={`Quantity for ${item.description}`}
                            type="number"
                            min={BILLING_INVOICE_LINE_QUANTITY_MIN}
                            max={BILLING_INVOICE_LINE_QUANTITY_MAX}
                            step="0.001"
                            value={item.quantity}
                            onChange={(event) =>
                              setItems((rows) =>
                                rows.map((row) =>
                                  row.id === item.id
                                    ? {
                                        ...row,
                                        quantity: Number(event.target.value),
                                      }
                                    : row,
                                ),
                              )
                            }
                          />
                        </td>
                        <td className="px-2 py-2 text-right tabular-nums whitespace-nowrap">
                          <Input
                            className="min-h-11 w-28"
                            aria-label={`Unit price for ${item.description}`}
                            inputMode="decimal"
                            value={item.unitPrice}
                            onChange={(event) =>
                              setItems((rows) =>
                                rows.map((row) =>
                                  row.id === item.id
                                    ? { ...row, unitPrice: event.target.value }
                                    : row,
                                ),
                              )
                            }
                          />
                        </td>
                        <td className="px-2 py-2 text-right tabular-nums whitespace-nowrap">
                          {isBillingCurrencyAmountInputValid(item.unitPrice) &&
                          isBillingInvoiceLineQuantityValid(item.quantity)
                            ? fmt(
                                centsToMoney(
                                  quantityLineTotalCents(
                                    moneyToCents(item.unitPrice),
                                    item.quantity,
                                  ),
                                ),
                              )
                            : "—"}
                        </td>
                        <td className="py-2 text-right">
                          <button
                            type="button"
                            aria-label={`Remove ${item.description}`}
                            className="text-muted-foreground hover:text-destructive transition-colors"
                            onClick={() => handleRemoveItem(item.id)}
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* Totals */}
        {items.length > 0 && (
          <div className="rounded-lg border border-border p-4 space-y-1 text-sm">
            {!previewTotals && taxConfigReady ? (
              <div className="mb-3">
                <InlineQueryMessage kind="error">
                  Set the practice tax rate between 0 and 100% and keep the
                  invoice total within the supported currency range before
                  creating this invoice.
                </InlineQueryMessage>
              </div>
            ) : taxConfigQuery.error || taxConfigMissing ? (
              <div className="mb-3">
                <InlineQueryMessage kind="error">
                  Unable to load practice tax settings. Preview totals omit tax
                  until settings load.
                </InlineQueryMessage>
              </div>
            ) : taxConfigQuery.isLoading ? (
              <div className="mb-3">
                <InlineQueryMessage kind="loading">
                  Loading practice tax settings...
                </InlineQueryMessage>
              </div>
            ) : null}
            <div className="flex justify-between">
              <span className="text-muted-foreground">Subtotal</span>
              <span className="tabular-nums">{fmt(subtotal)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">
                {untouchedSaved ? "Saved tax" : `Tax (${taxPercent}%)`}
              </span>
              <span className="tabular-nums">{fmt(tax)}</span>
            </div>
            <div className="flex justify-between font-semibold border-t border-border pt-1">
              <span>Total</span>
              <span className="tabular-nums">{fmt(total)}</span>
            </div>
          </div>
        )}

        {/* Due Date */}
        <div>
          <label className="block text-sm font-medium mb-1">
            {isEstimate ? "Valid until" : "Due Date"}
          </label>
          <Input
            type="date"
            value={dueDate}
            onChange={(e) => {
              setDueDateTouched(true);
              setDueDate(e.target.value);
            }}
          />
          {!dueDate && taxConfigQuery.isLoading ? (
            <p className="mt-1 text-xs text-muted-foreground">
              Loading practice date settings...
            </p>
          ) : null}
          {!dueDate && (taxConfigQuery.error || taxConfigMissing) ? (
            <p className="mt-1 text-xs text-destructive">
              Choose a due date manually. Practice settings could not load.
            </p>
          ) : null}
        </div>

        {/* Actions */}
        <div className="flex items-center gap-3 pt-2">
          <Button onClick={handleSubmit} disabled={!canSubmitInvoice}>
            {updateEstimate.isPending
              ? "Saving…"
              : initialInvoice
                ? "Save new proposal version"
                : createInvoice.isPending
                  ? "Creating..."
                  : isEstimate
                    ? "Create Estimate"
                    : "Create Invoice"}
          </Button>
          <Button variant="outline" onClick={leaveComposer}>
            Cancel
          </Button>
        </div>

        {(createInvoice.isError || updateEstimate.isError) && (
          <div className="rounded-lg border border-destructive bg-destructive/10 p-4 text-sm text-destructive">
            {updateEstimate.error?.message ?? createInvoice.error?.message}
          </div>
        )}
      </div>
    </fieldset>
  );
}
