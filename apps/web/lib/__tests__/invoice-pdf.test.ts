import { describe, expect, it } from "vitest";
import { generateInvoicePdf, type InvoiceData } from "../pdf";

const invoice: InvoiceData = {
  practiceName: "Synthetic Veterinary Clinic",
  clientName: "Synthetic Client",
  invoiceDate: "November 4, 2026",
  status: "sent",
  items: [{ description: "Consultation", quantity: 1, unitPrice: "$100.00", total: "$100.00" }],
  subtotal: "$100.00", tax: "$0.00", total: "$100.00",
  paidAmount: "$20.00", adjustedAmount: "$30.00", balanceDue: "$50.00",
};

describe("invoice PDF ledger totals", () => {
  it("paginates maximal clinic and owner identity blocks without clipping their final lines", () => {
    const doc = generateInvoicePdf({
      ...invoice,
      practiceName: "W".repeat(255),
      practiceAddress: "W".repeat(480) + " CLINIC-END",
      clientName: "W".repeat(128) + " " + "W".repeat(128),
      clientAddress: "W".repeat(480) + " OWNER-END",
      patientName: "W".repeat(255),
      items: [{ ...invoice.items[0]!, description: "TERMINAL SERVICE" }],
    });
    expect(doc.getNumberOfPages()).toBeGreaterThan(1);
    const pages = (
      doc.internal as unknown as { pages: string[][] }
    ).pages.slice(1);
    const all = pages.map((p) => p.join("\n")).join("\n");
    for (const text of [
      "CLINIC-END",
      "OWNER-END",
      "TERMINAL SERVICE",
      "Balance Due:",
    ])
      expect(all).toContain(text);
    for (const page of pages)
      for (const position of page
        .join("\n")
        .matchAll(/(-?[\d.]+) (-?[\d.]+) Td/g))
        expect(Number(position[2])).toBeGreaterThanOrEqual(30);
  });
  it("normalizes embedded newlines in every page identity without losing terminal content", () => {
    const doc = generateInvoicePdf({ ...invoice, practiceName: "C\n".repeat(120), clientName: "O\n".repeat(120), patientName: "P\n".repeat(50), items: Array.from({ length: 60 }, (_, i) => ({ ...invoice.items[0]!, description: i === 59 ? "TERMINAL SERVICE" : `Service ${i}` })) });
    expect(doc.getNumberOfPages()).toBeGreaterThan(1);
    const pages = (doc.internal as unknown as { pages: string[][] }).pages.slice(1);
    expect(pages.map(p => p.join("\n")).join("\n")).toContain("TERMINAL SERVICE");
    expect(pages.at(-1)!.join("\n")).toContain("Balance Due:");
    for (const page of pages) for (const line of page) for (const match of line.matchAll(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) Td/g)) expect(Number(match[2])).toBeGreaterThanOrEqual(30);
  });
  it("splits a single valid multiline description across pages and retains its terminal text", () => {
    const doc=generateInvoicePdf({...invoice,clientName:"Long Fictional Owner ".repeat(24),patientName:"Long Fictional Pet ".repeat(6),items:[{...invoice.items[0]!,description:"x\n".repeat(240)+"TERMINAL DETAIL"}]});
    expect(doc.getNumberOfPages()).toBeGreaterThan(4);
    const pages=(doc.internal as unknown as {pages:string[][]}).pages.slice(1);
    expect(pages.map(page=>page.join("\n")).join("\n")).toContain("TERMINAL DETAIL");
    for(const page of pages){expect(page.join("\n")).toContain("Synthetic Veterinary Clinic");}
    // All text baselines stay inside the printable page, including continued rows.
    for(const page of pages){for(const line of page){for(const match of line.matchAll(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) Td/g)){expect(Number(match[2])).toBeGreaterThanOrEqual(30);}}}
  });
  it("labels a void invoice as historical, never requesting payment",()=>{
    const output=generateInvoicePdf({...invoice,status:"void",dueDate:"December 4, 2026"}).output();
    expect(output).toContain("VOID - DO NOT PAY");expect(output).toContain("Historical balance:");expect(output).toContain("$100.00");
    expect(output).not.toContain("Balance Due:");expect(output).not.toContain("Due: December");
  });
  it("shows adjustments alongside payments and the remaining balance", () => {
    const output = generateInvoicePdf(invoice).output();
    for (const text of ["Credits / write-offs:", "$30.00", "Paid:", "$20.00", "Balance Due:", "$50.00"]) {
      expect(output).toContain(`(${text}) Tj`);
    }
    expect(output).not.toContain("($80.00) Tj");
  });

  it("prints a proposal without implying invoicing, payment or balance due", () => {
    const output = generateInvoicePdf({ ...invoice, isEstimate: true, dueDate: "December 4, 2026" }).output();
    for (const label of ["ESTIMATE", "PROPOSAL", "Subtotal:", "Tax:", "Total:", "$100.00"]) expect(output).toContain(`(${label}) Tj`);
    for (const label of ["INVOICE", "Paid:", "Balance Due:", "Credits / write-offs:"]) expect(output).not.toContain(`(${label}) Tj`);
    expect(output).toContain("Valid until:");
  });

  it("retains localized amounts and a fully settled balance verbatim", () => {
    const output = generateInvoicePdf({ ...invoice,
      subtotal: "1.000,00", total: "1.000,00", tax: "0,00",
      paidAmount: "200,00", adjustedAmount: "800,00", balanceDue: "0,00",
    }).output();
    expect(output).toContain("(800,00) Tj");
    expect(output).toContain("(0,00) Tj");
    expect(output).not.toContain("NaN");
  });

  it("moves totals together to a new page for a long invoice", () => {
    const doc = generateInvoicePdf({ ...invoice,
      items: Array.from({ length: 24 }, () => invoice.items[0]!),
    });
    expect(doc.getNumberOfPages()).toBe(2);
    const pages = (doc.internal as unknown as { pages: string[][] }).pages;
    expect(pages[1]!.join("\n")).not.toContain("(Subtotal:) Tj");
    for (const label of ["Subtotal:", "Total:", "Paid:", "Credits / write-offs:", "Balance Due:"]) {
      expect(pages[2]!.join("\n")).toContain(`(${label}) Tj`);
    }
  });
});
