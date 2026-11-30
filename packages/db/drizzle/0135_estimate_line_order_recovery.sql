-- Compare stable line identities independently of timestamp precision after JSON recovery.
-- Financial agreement evidence is immutable and distinct from clinical consent.
CREATE OR REPLACE FUNCTION estimate_proposal_matches_invoice(proposal_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT r.snapshot->>'invoiceId'=i.id::text
    AND r.snapshot->>'clientId'=i.client_id::text
    AND (r.snapshot->>'patientId') IS NOT DISTINCT FROM i.patient_id::text
    AND (r.snapshot->>'appointmentId') IS NOT DISTINCT FROM i.appointment_id::text
    AND (r.snapshot->>'validUntil') IS NOT DISTINCT FROM i.due_date::text
    AND (r.snapshot->>'subtotal')::numeric=i.subtotal
    AND (r.snapshot->>'tax')::numeric=i.tax
    AND (r.snapshot->>'total')::numeric=i.total
    AND (SELECT coalesce(jsonb_agg(line ORDER BY line->>'id'),'[]'::jsonb) FROM jsonb_array_elements(r.snapshot->'items') line)=coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id',li.id,'description',li.description,'quantity',li.quantity,
      'unitPrice',li.unit_price::text,'total',li.total::text,'taxable',li.taxable,
      'itemType',li.item_type,'itemId',li.item_id) ORDER BY li.id)
      FROM invoice_items li WHERE li.invoice_id=i.id AND li.deleted_at IS NULL),'[]'::jsonb)
    AND NOT EXISTS(SELECT 1 FROM invoice_items li WHERE li.invoice_id=i.id AND li.deleted_at IS NULL
      AND (li.source_prescription_id IS NOT NULL OR li.source_dispense_charge_id IS NOT NULL))
    FROM estimate_proposal_revisions r JOIN invoices i ON i.id=r.invoice_id AND i.practice_id=r.practice_id
    WHERE r.id=proposal_id),false);
$$;
