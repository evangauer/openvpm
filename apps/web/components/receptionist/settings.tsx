"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { Phone, Save } from "lucide-react";
import { toast } from "sonner";
import { receptionistConfigSchema, type ReceptionistConfigInput } from "@openpims/receptionist";
import { trpc } from "@/lib/trpc";
import { useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { FormField } from "@/components/ui/form-field";
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from "@/components/ui/card";
import { EmptyState } from "@/components/common/empty-state";
import { ReceptionistError, ReceptionistLoading } from "./feedback";
import { durationLabel } from "./presentation";

const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function ReceptionistSettings() {
  const [selectedLocation, setSelectedLocation] = useState("");
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const locations = trpc.receptionist.listLocations.useQuery(undefined, { retry: false });
  const availability = trpc.receptionist.availability.useQuery(undefined, { retry: false });
  const locationId = selectedLocation || locations.data?.[0]?.id || "";
  if (locations.isLoading || availability.isLoading) return <ReceptionistLoading>Loading settings…</ReceptionistLoading>;
  if (locations.error || availability.error || !availability.data) return <ReceptionistError onRetry={() => { void locations.refetch(); void availability.refetch(); }} />;
  if (!availability.data.canManage) return <p className="p-6 text-sm text-muted-foreground">A practice administrator can change receptionist settings.</p>;
  if (!locationId) return <EmptyState icon={Phone} title="Add a practice location first" description="The receptionist connects calls to a location and its team." />;
  const state = availability.data;
  return (
    <div className="flex flex-col gap-5 py-4">
      <Card>
        <CardHeader>
          <CardTitle>Connect your front desk</CardTitle>
          <CardDescription>Grok answers with the practice information you approve below. Staff review messages and appointment requests in the call inbox.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {state.message ? <p role="status" className="text-sm text-muted-foreground">{state.message}</p> : null}
          <p className="text-sm text-muted-foreground">
            {state.mode === "hosted" ? "Managed phone setup and a configured voice allowance are required before calls can be answered." : "Your server administrator connects a phone number and your xAI account. Provider credentials stay on the server."}
          </p>
          {state.usage ? <p className="text-sm">This month: {durationLabel(state.usage.usedSeconds)} used · {durationLabel(state.usage.reservedSeconds)} reserved for calls{state.usage.includedSeconds != null ? ` · ${durationLabel(state.usage.includedSeconds)} allowance` : ""}. Voice usage is separate from text AI actions. Automatic overage charging is not enabled.</p> : null}
          <FormField label="Practice location" htmlFor="receptionist-location">
            <select id="receptionist-location" className={selectClass} value={locationId} disabled={isSaving} onChange={(event) => {
              if (hasUnsavedChanges && !window.confirm("Discard unsaved receptionist settings for this location?")) return;
              setHasUnsavedChanges(false);
              setSelectedLocation(event.target.value);
            }}>
              {locations.data?.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
            </select>
          </FormField>
        </CardContent>
        <CardFooter><Button asChild variant="outline"><Link href="/receptionist">Open call inbox</Link></Button></CardFooter>
      </Card>
      <LocationSettings key={locationId} locationId={locationId} onDirtyChanged={setHasUnsavedChanges} onSavingChanged={setIsSaving} />
    </div>
  );
}

function LocationSettings({ locationId, onDirtyChanged, onSavingChanged }: { locationId: string; onDirtyChanged: (dirty: boolean) => void; onSavingChanged: (saving: boolean) => void }) {
  const result = trpc.receptionist.getConfig.useQuery({ locationId }, { retry: false, refetchOnWindowFocus: false });
  if (result.isLoading) return <ReceptionistLoading>Loading this location…</ReceptionistLoading>;
  if (result.error || !result.data) return <ReceptionistError onRetry={() => void result.refetch()} />;
  const { config, phoneNumbers, timezone, locationName } = result.data;
  const initial: ReceptionistConfigInput = {
    locationId,
    enabled: config.enabled,
    greeting: config.greeting,
    instructions: config.instructions,
    hours: config.hours,
    transferNumber: config.transferNumber,
    voice: config.voice,
    maxCallSeconds: config.maxCallSeconds,
    maxConcurrentCalls: config.maxConcurrentCalls,
  };
  return <SettingsForm key={JSON.stringify(initial)} initial={initial} phoneNumbers={phoneNumbers} timezone={timezone} locationName={locationName} onDirtyChanged={onDirtyChanged} onSavingChanged={onSavingChanged} />;
}

function SettingsForm({ initial, phoneNumbers, timezone, locationName, onDirtyChanged, onSavingChanged }: {
  initial: ReceptionistConfigInput;
  phoneNumbers: string[];
  timezone: string;
  locationName: string;
  onDirtyChanged: (dirty: boolean) => void;
  onSavingChanged: (saving: boolean) => void;
}) {
  const utils = trpc.useUtils();
  const [form, setForm] = useState(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const dirty = JSON.stringify(initial) !== JSON.stringify(form);
  useUnsavedChangesGuard(dirty, "Your receptionist settings are not saved. Leave and discard these changes?");
  const save = trpc.receptionist.saveConfig.useMutation({
    onSuccess: async () => {
      onDirtyChanged(false);
      await Promise.all([
        utils.receptionist.getConfig.invalidate({ locationId: initial.locationId }),
        utils.receptionist.availability.invalidate(),
      ]);
      toast.success("Receptionist settings saved");
    },
    onError: (error) => toast.error(error.message),
    onSettled: () => onSavingChanged(false),
  });
  function update<K extends keyof ReceptionistConfigInput>(key: K, value: ReceptionistConfigInput[K]) {
    const next = { ...form, [key]: value };
    setForm(next);
    onDirtyChanged(JSON.stringify(next) !== JSON.stringify(initial));
    setErrors((current) => ({ ...current, [key]: "" }));
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = receptionistConfigSchema.safeParse(form);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) next[String(issue.path[0])] ??= issue.message;
      setErrors(next);
      return;
    }
    onSavingChanged(true);
    save.mutate(parsed.data);
  }
  return (
    <form onSubmit={submit}>
      <fieldset disabled={save.isPending} className="min-w-0">
      <Card>
        <CardHeader>
          <CardTitle>{locationName} reception</CardTitle>
          <CardDescription>{phoneNumbers.length ? `Assigned line: ${phoneNumbers.join(", ")}` : "No phone number assigned. Your server administrator must connect this location before enabling calls."} · {timezone}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <label className="flex items-start gap-3 text-sm">
            <Checkbox checked={form.enabled} disabled={save.isPending || (!phoneNumbers.length && !form.enabled)} onChange={(event) => update("enabled", event.target.checked)} />
            <span><span className="font-medium">Answer calls with the AI receptionist</span><span className="mt-1 block text-muted-foreground">Enabling allows calls once the phone connection is configured. Place a test call before forwarding your practice&apos;s main line.</span></span>
          </label>
          <FormField label="Opening greeting" htmlFor="receptionist-greeting" error={errors.greeting} required description="Identify the practice and tell callers they are speaking with an AI receptionist.">
            <Textarea id="receptionist-greeting" value={form.greeting} onChange={(e) => update("greeting", e.target.value)} maxLength={1000} rows={3} aria-invalid={Boolean(errors.greeting)} required />
          </FormField>
          <FormField label="Reception hours and after-hours instructions" htmlFor="receptionist-hours" error={errors.hours} description={`Use the practice timezone (${timezone}). Include where callers should go when the team is unavailable.`}>
            <Textarea id="receptionist-hours" value={form.hours} onChange={(e) => update("hours", e.target.value)} maxLength={2000} rows={3} aria-invalid={Boolean(errors.hours)} />
          </FormField>
          <FormField label="Approved practice information" htmlFor="receptionist-facts" error={errors.instructions} description="Include services, directions, routine questions, and your emergency contact instructions. Do not put patient records, passwords, or clinical treatment instructions here.">
            <Textarea id="receptionist-facts" value={form.instructions} onChange={(e) => update("instructions", e.target.value)} maxLength={12000} rows={7} aria-invalid={Boolean(errors.instructions)} />
          </FormField>
          <FormField label="Staff transfer number" htmlFor="receptionist-transfer" error={errors.transferNumber} description="International format, for example +12025550123. Leave blank to take messages only. Use a staffed line that does not forward back to this receptionist.">
            <Input id="receptionist-transfer" type="tel" value={form.transferNumber ?? ""} onChange={(e) => update("transferNumber", e.target.value || null)} maxLength={16} placeholder="+12025550123" aria-invalid={Boolean(errors.transferNumber)} />
          </FormField>
          <div className="grid gap-4 sm:grid-cols-3">
            <FormField label="Voice" htmlFor="receptionist-voice" error={errors.voice}>
              <select id="receptionist-voice" className={selectClass} value={form.voice} onChange={(e) => update("voice", e.target.value as ReceptionistConfigInput["voice"])}>
                {["Ara", "Rex", "Sal", "Eve", "Leo"].map((voice) => <option key={voice} value={voice}>{voice}</option>)}
              </select>
            </FormField>
            <FormField label="Maximum call seconds" htmlFor="receptionist-duration" error={errors.maxCallSeconds} description="60–900 seconds per call.">
              <Input id="receptionist-duration" type="number" min={60} max={900} step={1} value={form.maxCallSeconds} onChange={(e) => update("maxCallSeconds", e.target.valueAsNumber)} aria-invalid={Boolean(errors.maxCallSeconds)} required />
            </FormField>
            <FormField label="Concurrent practice calls" htmlFor="receptionist-concurrency" error={errors.maxConcurrentCalls} description="Admit a call to this line only while the practice has fewer than this many active calls (1–5).">
              <Input id="receptionist-concurrency" type="number" min={1} max={5} step={1} value={form.maxConcurrentCalls} onChange={(e) => update("maxConcurrentCalls", e.target.valueAsNumber)} aria-invalid={Boolean(errors.maxConcurrentCalls)} required />
            </FormField>
          </div>
          <p className="text-sm text-muted-foreground">The receptionist can answer practice questions, take messages and appointment requests, and connect callers to your team. It does not book appointments, give clinical advice, or access patient charts. Call transcripts and messages are saved for authorized practice staff.</p>
        </CardContent>
        <CardFooter className="flex-wrap gap-3">
          <Button type="submit" disabled={save.isPending || !dirty}><Save className="mr-2 size-4" aria-hidden="true" />{save.isPending ? "Saving…" : "Save settings"}</Button>
          {dirty ? <p role="status" className="text-sm text-muted-foreground">Unsaved changes</p> : null}
        </CardFooter>
      </Card>
      </fieldset>
    </form>
  );
}
