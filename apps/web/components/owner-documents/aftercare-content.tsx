import React from "react";
import type { OwnerAftercareSnapshot } from "@openpims/db";
export function AftercareContent({
  snapshot: s,
}: {
  snapshot: OwnerAftercareSnapshot;
}) {
  const section = (title: string, text: string | null) =>
    text ? (
      <section>
        <h3 className="font-semibold">{title}</h3>
        <p className="whitespace-pre-wrap break-words">{text}</p>
      </section>
    ) : null;
  return (
    <div className="space-y-4 text-sm [overflow-wrap:anywhere]">
      <div className="rounded-lg border p-3">
        <h2 className="text-lg font-semibold">
          {s.patientName} · {s.species}
        </h2>
        <p>Owner: {s.clientName}</p>
        <p>{s.practiceName}</p>
        <p>
          Visit:{" "}
          {new Intl.DateTimeFormat("en-US", {
            dateStyle: "medium",
            timeStyle: "short",
            timeZone: s.timezone ?? "UTC",
          }).format(new Date(s.visitAt))}{" "}
          ({s.timezone ?? "UTC"})
        </p>
        <p>Finalized by {s.clinicalFinalizerName}</p>
      </div>
      {section("Diagnosis", s.diagnosis)}
      {s.medications.length > 0 && (
        <section>
          <h3 className="font-semibold">Medications</h3>
          <ul className="space-y-3">
            {s.medications.map((m, i) => (
              <li key={i}>
                <p className="font-medium">{m.name}</p>
                <p>
                  {m.dosage} · {m.frequency}
                </p>
                {m.instructions && (
                  <p className="whitespace-pre-wrap">{m.instructions}</p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {s.instructions.length > 0 && (
        <section>
          <h3 className="font-semibold">Home care</h3>
          <ul className="list-disc space-y-2 pl-5">
            {s.instructions.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </section>
      )}
      {section("When to seek help", s.warningSigns)}
      {section("Follow-up", s.followUpDate)}
      {section("Follow-up instructions", s.followUpNotes)}
      {(s.practicePhone || s.practiceEmail) && (
        <p className="border-t pt-3">
          Contact {s.practiceName}: {s.practicePhone}
          {s.practicePhone && s.practiceEmail ? " · " : ""}
          {s.practiceEmail}
        </p>
      )}
    </div>
  );
}
