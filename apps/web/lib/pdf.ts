import jsPDF from "jspdf";
import { soapSectionText } from "@/lib/records/soap-content";

// ---------------------------------------------------------------------------
// Shared constants
// ---------------------------------------------------------------------------

const COLOR_TEAL = "#0d9488";
const COLOR_DARK = "#333333";
const COLOR_GRAY = "#666666";
const COLOR_LIGHT_GRAY = "#eeeeee";
const FONT = "helvetica";
const PAGE_MARGIN = 20; // mm
const PAGE_WIDTH = 210; // A4 / letter approximate usable width
const CONTENT_WIDTH = PAGE_WIDTH - PAGE_MARGIN * 2;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function identityText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return [
    parseInt(h.substring(0, 2), 16),
    parseInt(h.substring(2, 4), 16),
    parseInt(h.substring(4, 6), 16),
  ];
}

function setColor(doc: jsPDF, hex: string) {
  const [r, g, b] = hexToRgb(hex);
  doc.setTextColor(r, g, b);
}

function drawLine(doc: jsPDF, y: number) {
  const [r, g, b] = hexToRgb(COLOR_LIGHT_GRAY);
  doc.setDrawColor(r, g, b);
  doc.setLineWidth(0.5);
  doc.line(PAGE_MARGIN, y, PAGE_WIDTH - PAGE_MARGIN, y);
}

/**
 * Check remaining space on page; add a new page if needed.
 * Returns the (potentially reset) y position.
 */
function ensureSpace(doc: jsPDF, y: number, needed: number): number {
  const pageHeight = doc.internal.pageSize.getHeight();
  if (y + needed > pageHeight - 20) {
    doc.addPage();
    return PAGE_MARGIN;
  }
  return y;
}

function formatGeneratedDateUtc(): string {
  return new Date().toLocaleDateString("en-US", { timeZone: "UTC" });
}

/**
 * Brand mark: a white paw print on a teal rounded square, drawn with
 * primitives so PDFs need no image asset. Matches the in-app brand color.
 */
function drawPawMark(doc: jsPDF, x: number, y: number, size: number) {
  const [r, g, b] = hexToRgb(COLOR_TEAL);
  doc.setFillColor(r, g, b);
  doc.roundedRect(x, y, size, size, size * 0.22, size * 0.22, "F");

  doc.setFillColor(255, 255, 255);
  const cx = x + size / 2;
  const s = size / 12;
  // Main pad
  doc.ellipse(cx, y + 7.7 * s, 2.7 * s, 2.2 * s, "F");
  // Four toes
  doc.circle(cx - 3.3 * s, y + 4.7 * s, 1.15 * s, "F");
  doc.circle(cx - 1.15 * s, y + 3.5 * s, 1.15 * s, "F");
  doc.circle(cx + 1.15 * s, y + 3.5 * s, 1.15 * s, "F");
  doc.circle(cx + 3.3 * s, y + 4.7 * s, 1.15 * s, "F");
}

// ---------------------------------------------------------------------------
// 1. Invoice PDF
// ---------------------------------------------------------------------------

export interface InvoiceData {
  publicationLabel?: string;
  isEstimate?: boolean;
  practiceName: string;
  practiceAddress?: string;
  practicePhone?: string;
  practiceEmail?: string;
  clientName: string;
  clientEmail?: string;
  clientAddress?: string;
  patientName?: string;
  invoiceDate: string;
  dueDate?: string;
  status: string;
  items: Array<{
    description: string;
    quantity: number;
    unitPrice: string;
    total: string;
  }>;
  subtotal: string;
  tax: string;
  total: string;
  paidAmount: string;
  /** Region-formatted sum of credits and write-offs from the invoice ledger. */
  adjustedAmount: string;
  /** Region-formatted authoritative balance from the invoice ledger. */
  balanceDue: string;
}

export function generateInvoicePdf(data: InvoiceData): jsPDF {
  const doc = new jsPDF();
  let y = PAGE_MARGIN;

  const continuation=()=>{
    doc.addPage();y=PAGE_MARGIN;doc.setFont(FONT,"bold");doc.setFontSize(10);setColor(doc,COLOR_DARK);
    for(const text of [data.practiceName,`${data.isEstimate?"Estimate":"Invoice"}${data.publicationLabel?` · ${data.publicationLabel}`:""}`,`Owner: ${data.clientName}${data.patientName?` | Patient: ${data.patientName}`:""}`]){const lines=doc.splitTextToSize(identityText(text),CONTENT_WIDTH);doc.text(lines,PAGE_MARGIN,y);y+=lines.length*5;}
    y+=5;doc.setFont(FONT,"normal");doc.setFontSize(9);
  };
  const bottom=doc.internal.pageSize.getHeight()-25;
  const identitySpace = (height: number) => {
    if (y + height <= bottom) return;
    const font = doc.getFont(), size = doc.getFontSize(), color = doc.getTextColor();
    continuation();
    doc.setFont(font.fontName, font.fontStyle); doc.setFontSize(size); doc.setTextColor(color);
  };

  // --- INVOICE title (right-aligned) -----------------------------------------
  doc.setFont(FONT, "bold");
  doc.setFontSize(28);
  setColor(doc, COLOR_DARK);
  doc.text(data.isEstimate ? "ESTIMATE" : "INVOICE", PAGE_WIDTH - PAGE_MARGIN, PAGE_MARGIN, {
    align: "right",
  });

  // Status badge
  doc.setFontSize(10);
  const statusLabel = data.isEstimate ? "PROPOSAL" : data.status.toUpperCase();
  const statusWidth = doc.getTextWidth(statusLabel) + 8;
  const statusX = PAGE_WIDTH - PAGE_MARGIN - statusWidth;
  const statusY = PAGE_MARGIN + 6;
  const [tr, tg, tb] = hexToRgb(COLOR_TEAL);
  doc.setFillColor(tr, tg, tb);
  doc.roundedRect(statusX, statusY, statusWidth, 7, 1, 1, "F");
  doc.setTextColor(255, 255, 255);
  doc.text(statusLabel, statusX + statusWidth / 2, statusY + 5, {
    align: "center",
  });

  // Date info right side
  setColor(doc, COLOR_GRAY);
  doc.setFont(FONT, "normal");
  doc.setFontSize(9);
  let dateY = statusY + 12;
  doc.text(`Date: ${data.invoiceDate}`, PAGE_WIDTH - PAGE_MARGIN, dateY, {
    align: "right",
  });
  if (data.dueDate && data.status !== "void") {
    dateY += 4;
    doc.text(`${data.isEstimate ? "Valid until" : "Due"}: ${data.dueDate}`, PAGE_WIDTH - PAGE_MARGIN, dateY, {
      align: "right",
    });
  }

  if(data.publicationLabel){dateY+=5;doc.text(data.publicationLabel,PAGE_WIDTH-PAGE_MARGIN,dateY,{align:"right"});}
  // --- Header: Practice info -------------------------------------------------
  doc.setFont(FONT, "bold");
  doc.setFontSize(20);
  setColor(doc, COLOR_TEAL);
  const practiceLines = doc.splitTextToSize(identityText(data.practiceName), CONTENT_WIDTH * 0.53);
  for (const line of practiceLines) { identitySpace(8); doc.text(line, PAGE_MARGIN, y); y += 8; }

  doc.setFont(FONT, "normal");
  doc.setFontSize(9);
  setColor(doc, COLOR_GRAY);
  for (const contact of [data.practiceAddress, data.practicePhone, data.practiceEmail]) {
    if (!contact) continue;
    const lines = doc.splitTextToSize(identityText(contact), CONTENT_WIDTH * 0.53);
    for (const line of lines) { identitySpace(4); doc.text(line, PAGE_MARGIN, y); y += 4; }
  }

  identitySpace(16);
  y = Math.max(y, dateY) + 8;
  drawLine(doc, y);
  y += 8;

  // --- Bill To ---------------------------------------------------------------
  identitySpace(20);
  doc.setFont(FONT, "bold");
  doc.setFontSize(10);
  setColor(doc, COLOR_DARK);
  doc.text(data.isEstimate?"PREPARED FOR":"BILL TO", PAGE_MARGIN, y);
  y += 5;

  doc.setFont(FONT, "normal");
  doc.setFontSize(10);
  setColor(doc, COLOR_GRAY);
  const identityLine=(value:string)=>{const lines=doc.splitTextToSize(identityText(value),CONTENT_WIDTH);for(const line of lines){identitySpace(5);doc.text(line,PAGE_MARGIN,y);y+=5;}};
  identityLine(data.clientName);
  if(data.clientAddress)identityLine(data.clientAddress);
  if(data.clientEmail)identityLine(data.clientEmail);
  if(data.patientName){y+=2;doc.setFont(FONT,"italic");setColor(doc,COLOR_DARK);identityLine(`Patient: ${data.patientName}`);}

  y += 6;

  // --- Line Items Table ------------------------------------------------------
  const colX = {
    desc: PAGE_MARGIN,
    qty: PAGE_MARGIN + CONTENT_WIDTH * 0.55,
    unit: PAGE_MARGIN + CONTENT_WIDTH * 0.7,
    total: PAGE_WIDTH - PAGE_MARGIN,
  };

  const tableHeader=()=>{
    const [lr,lg,lb]=hexToRgb(COLOR_LIGHT_GRAY);doc.setFillColor(lr,lg,lb);doc.rect(PAGE_MARGIN,y-4,CONTENT_WIDTH,8,"F");
    doc.setFont(FONT,"bold");doc.setFontSize(9);setColor(doc,COLOR_DARK);
    doc.text("Description",colX.desc+2,y);doc.text("Qty",colX.qty,y,{align:"center"});doc.text("Unit Price",colX.unit,y,{align:"center"});doc.text("Total",colX.total-2,y,{align:"right"});y+=8;
    doc.setFont(FONT,"normal");
  };
  if(y+20>bottom)continuation();
  tableHeader();
  for(const item of data.items){
    doc.setFont(FONT,"normal");doc.setFontSize(9);setColor(doc,COLOR_DARK);
    const lines:string[]=doc.splitTextToSize(item.description,colX.qty-colX.desc-17);
    let offset=0;
    while(offset<lines.length){
      if(y+8>bottom){continuation();tableHeader();}
      const available=Math.max(1,Math.floor((bottom-y-3)/4.5));
      const chunk=lines.slice(offset,offset+available);
      doc.text(chunk,colX.desc+2,y);
      if(offset===0){doc.text(String(item.quantity),colX.qty,y,{align:"center"});doc.text(item.unitPrice,colX.unit,y,{align:"center"});doc.text(item.total,colX.total-2,y,{align:"right"});}
      y+=Math.max(6,chunk.length*4.5+3);offset+=chunk.length;
      if(offset<lines.length){continuation();tableHeader();}
    }
  }
  // Keep authoritative totals together, preserving identity if they need a new page.
  if(y+66>bottom)continuation();
  y+=4;drawLine(doc,y);y+=8;

  // --- Totals ----------------------------------------------------------------
  const totalsX = PAGE_WIDTH - PAGE_MARGIN - 80;
  const totalsValX = PAGE_WIDTH - PAGE_MARGIN;

  doc.setFont(FONT, "normal");
  doc.setFontSize(10);
  setColor(doc, COLOR_GRAY);

  doc.text("Subtotal:", totalsX, y);
  doc.text(data.subtotal, totalsValX, y, { align: "right" });
  y += 6;

  doc.text("Tax:", totalsX, y);
  doc.text(data.tax, totalsValX, y, { align: "right" });
  y += 6;

  drawLine(doc, y);
  y += 6;

  doc.setFont(FONT, "bold");
  doc.setFontSize(12);
  setColor(doc, COLOR_DARK);
  doc.text("Total:", totalsX, y);
  doc.text(data.total, totalsValX, y, { align: "right" });
  y += 7;

  doc.setFont(FONT, "normal");
  doc.setFontSize(10);
  setColor(doc, COLOR_GRAY);
  if (!data.isEstimate) {
  doc.text("Paid:", totalsX, y);
  doc.text(data.paidAmount, totalsValX, y, { align: "right" });
  y += 6;

  doc.text("Credits / write-offs:", totalsX, y);
  doc.text(data.adjustedAmount, totalsValX, y, { align: "right" });
  y += 6;

  // Use the server's ledger balance; never parse localized currency strings.
  doc.setFont(FONT, "bold");
  setColor(doc, COLOR_TEAL);
  doc.text(data.status === "void" ? "Historical balance:" : "Balance Due:", totalsX, y);
  doc.text(data.balanceDue, totalsValX, y, { align: "right" });
  if(data.status === "void"){y+=7;doc.text("VOID - DO NOT PAY",PAGE_MARGIN,y);}

  } else {
    doc.text("Proposal only. No payment is due until invoiced.", PAGE_MARGIN, y);
  }

  // Repeated page identity and page counts remain visible on printed copies.
  const pageHeight=doc.internal.pageSize.getHeight(),pages=doc.getNumberOfPages();
  for(let page=1;page<=pages;page++){
    doc.setPage(page);doc.setFont(FONT,"normal");doc.setFontSize(8);setColor(doc,COLOR_GRAY);
    doc.text(data.isEstimate?"Estimate / proposal":"Invoice",PAGE_MARGIN,pageHeight-15);
    doc.text(`Page ${page} of ${pages}`,PAGE_WIDTH-PAGE_MARGIN,pageHeight-15,{align:"right"});
  }

  return doc;
}

// ---------------------------------------------------------------------------
// 2. Prescription Label PDF
// ---------------------------------------------------------------------------

export interface PrescriptionLabelData {
  practiceName: string;
  practicePhone?: string;
  patientName: string;
  clientName: string;
  species: string;
  medicationName: string;
  dosage: string;
  frequency: string;
  instructions?: string;
  prescribedBy: string;
  startDate: string;
  quantity?: string;
  refillsRemaining?: number;
}

export function generatePrescriptionLabelPdf(
  data: PrescriptionLabelData,
): jsPDF {
  // 4" x 2" landscape at 72 DPI  ➜  288 x 144 points
  const doc = new jsPDF({ format: [144, 288], orientation: "landscape" });

  // Convert points to mm for internal use (1 pt = 0.3528 mm)
  const W = 288 * 0.3528; // ~101.6 mm
  const H = 144 * 0.3528; // ~50.8 mm
  const M = 4; // margin in mm
  let y = M + 3;

  // Practice info
  doc.setFont(FONT, "bold");
  doc.setFontSize(9);
  setColor(doc, COLOR_TEAL);
  doc.text(data.practiceName, W / 2, y, { align: "center" });
  y += 3.5;

  if (data.practicePhone) {
    doc.setFont(FONT, "normal");
    doc.setFontSize(7);
    setColor(doc, COLOR_GRAY);
    doc.text(data.practicePhone, W / 2, y, { align: "center" });
    y += 3;
  }

  // Divider
  const [lr, lg, lb] = hexToRgb(COLOR_LIGHT_GRAY);
  doc.setDrawColor(lr, lg, lb);
  doc.setLineWidth(0.3);
  doc.line(M, y, W - M, y);
  y += 3;

  // Patient / Client
  doc.setFont(FONT, "normal");
  doc.setFontSize(7);
  setColor(doc, COLOR_DARK);
  doc.text(`Patient: ${data.patientName} (${data.species})`, M, y);
  doc.text(`Owner: ${data.clientName}`, W - M, y, { align: "right" });
  y += 4;

  // Medication (bold, larger)
  doc.setFont(FONT, "bold");
  doc.setFontSize(10);
  setColor(doc, COLOR_DARK);
  doc.text(data.medicationName, M, y);
  y += 4;

  // Dosage & frequency
  doc.setFontSize(8);
  doc.text(`${data.dosage}  —  ${data.frequency}`, M, y);
  y += 4;

  // Instructions
  if (data.instructions) {
    doc.setFont(FONT, "normal");
    doc.setFontSize(7);
    setColor(doc, COLOR_DARK);
    const lines = doc.splitTextToSize(data.instructions, W - M * 2);
    doc.text(lines, M, y);
    y += lines.length * 3;
  }

  y += 1;

  // Prescriber & date
  doc.setFont(FONT, "normal");
  doc.setFontSize(6.5);
  setColor(doc, COLOR_GRAY);
  doc.text(`Prescribed by: ${data.prescribedBy}`, M, y);
  doc.text(`Date: ${data.startDate}`, W - M, y, { align: "right" });
  y += 3;

  // Quantity & refills
  const extras: string[] = [];
  if (data.quantity) extras.push(`Qty: ${data.quantity}`);
  if (data.refillsRemaining !== undefined)
    extras.push(`Refills: ${data.refillsRemaining}`);
  if (extras.length > 0) {
    doc.text(extras.join("   |   "), M, y);
  }

  return doc;
}

// ---------------------------------------------------------------------------
// 3. Medical Record Summary PDF
// ---------------------------------------------------------------------------

export interface MedicalSummaryData {
  practiceName: string;
  practiceAddress?: string;
  practicePhone?: string;
  patientName: string;
  species: string;
  breed?: string;
  sex?: string;
  dob?: string;
  color?: string;
  microchip?: string;
  clientName: string;
  clientPhone?: string;
  clientEmail?: string;
  allergies: Array<{
    allergen: string;
    severity: string;
    reaction?: string;
  }>;
  problems: Array<{ description: string; status: string; onsetDate?: string }>;
  vaccinations: Array<{ name: string; date: string; nextDue?: string }>;
  recentNotes: Array<{
    date: string;
    subjective?: string;
    objective?: string;
    assessment?: string;
    plan?: string;
    imported?: boolean;
    authorName?: string;
    finalizerName?: string;
    finalizedAt?: string;
    replacementForLabel?: string;
    addenda?: Array<{ content: string; authorName: string; createdAt: string }>;
  }>;
  chartNotes?: {
    items: Array<{
      date: string;
      type: string;
      authorName: string;
      content: string;
    }>;
    hasMore: boolean;
  } | null;
  recordCorrections?: Array<{
    recordLabel: string;
    reason: string;
    correctedByName: string;
    correctedAt: string;
    replacementLabel?: string;
  }>;
  prescriptions: Array<{
    medication: string;
    dosage: string;
    frequency: string;
    status: string;
  }>;
  generatedDate?: string;
}

export function generateMedicalSummaryPdf(data: MedicalSummaryData): jsPDF {
  const doc = new jsPDF();
  let y = PAGE_MARGIN;

  function writeWrappedText(
    value: string,
    x: number,
    width: number,
    lineHeight = 4,
  ) {
    const lines = doc.splitTextToSize(value, width) as string[];
    for (const line of lines) {
      y = ensureSpace(doc, y, lineHeight + 1);
      doc.text(line, x, y);
      y += lineHeight;
    }
  }

  // ---- Helper: section heading ---------------------------------------------
  function sectionHeading(title: string) {
    y = ensureSpace(doc, y, 16);
    y += 4;
    doc.setFont(FONT, "bold");
    doc.setFontSize(12);
    setColor(doc, COLOR_TEAL);
    doc.text(title, PAGE_MARGIN, y);
    y += 2;
    const [r, g, b] = hexToRgb(COLOR_TEAL);
    doc.setDrawColor(r, g, b);
    doc.setLineWidth(0.5);
    doc.line(PAGE_MARGIN, y, PAGE_WIDTH - PAGE_MARGIN, y);
    y += 6;
  }

  // ---- Header ---------------------------------------------------------------
  // Stacked top to bottom (logo, clinic name, document title) so any
  // clinic-name length fits without colliding with the title.
  const logoSize = 12;
  drawPawMark(doc, PAGE_MARGIN, y, logoSize);
  y += logoSize + 8;

  doc.setFont(FONT, "bold");
  doc.setFontSize(20);
  setColor(doc, COLOR_TEAL);
  const nameLines = doc.splitTextToSize(data.practiceName, CONTENT_WIDTH);
  doc.text(nameLines, PAGE_MARGIN, y);
  y += nameLines.length * 8;

  doc.setFont(FONT, "normal");
  doc.setFontSize(9);
  setColor(doc, COLOR_GRAY);
  if (data.practiceAddress) {
    doc.text(data.practiceAddress, PAGE_MARGIN, y);
    y += 4;
  }
  if (data.practicePhone) {
    doc.text(data.practicePhone, PAGE_MARGIN, y);
    y += 4;
  }
  y += 4;

  doc.setFont(FONT, "bold");
  doc.setFontSize(16);
  setColor(doc, COLOR_DARK);
  doc.text("MEDICAL RECORD SUMMARY", PAGE_MARGIN, y);

  y += 3;
  drawLine(doc, y);
  y += 8;

  // ---- Patient Info ---------------------------------------------------------
  sectionHeading("Patient Information");

  doc.setFont(FONT, "normal");
  doc.setFontSize(10);
  setColor(doc, COLOR_DARK);

  const patientFields: [string, string | undefined][] = [
    ["Name", data.patientName],
    ["Species", data.species],
    ["Breed", data.breed],
    ["Sex", data.sex],
    ["Date of Birth", data.dob],
    ["Color", data.color],
    ["Microchip", data.microchip],
  ];

  const colMid = PAGE_MARGIN + CONTENT_WIDTH / 2;
  let col = 0;
  for (const [label, value] of patientFields) {
    if (value === undefined) continue;
    const xPos = col === 0 ? PAGE_MARGIN : colMid;
    doc.setFont(FONT, "bold");
    doc.text(`${label}: `, xPos, y);
    const labelW = doc.getTextWidth(`${label}: `);
    doc.setFont(FONT, "normal");
    doc.text(value, xPos + labelW, y);
    col++;
    if (col === 2) {
      col = 0;
      y += 6;
    }
  }
  if (col !== 0) y += 6;

  // ---- Owner Info -----------------------------------------------------------
  sectionHeading("Owner Information");

  doc.setFont(FONT, "normal");
  doc.setFontSize(10);
  setColor(doc, COLOR_DARK);

  doc.setFont(FONT, "bold");
  doc.text("Name: ", PAGE_MARGIN, y);
  doc.setFont(FONT, "normal");
  doc.text(data.clientName, PAGE_MARGIN + doc.getTextWidth("Name: "), y);
  y += 6;

  if (data.clientPhone) {
    doc.setFont(FONT, "bold");
    doc.text("Phone: ", PAGE_MARGIN, y);
    doc.setFont(FONT, "normal");
    doc.text(data.clientPhone, PAGE_MARGIN + doc.getTextWidth("Phone: "), y);
    y += 6;
  }
  if (data.clientEmail) {
    doc.setFont(FONT, "bold");
    doc.text("Email: ", PAGE_MARGIN, y);
    doc.setFont(FONT, "normal");
    doc.text(data.clientEmail, PAGE_MARGIN + doc.getTextWidth("Email: "), y);
    y += 6;
  }

  // ---- Allergies ------------------------------------------------------------
  if (data.allergies.length > 0) {
    sectionHeading("Allergies");

    doc.setFontSize(10);
    for (const allergy of data.allergies) {
      y = ensureSpace(doc, y, 8);
      // Highlight background for allergies
      const [ar, ag, ab] = hexToRgb("#fef2f2"); // light red
      doc.setFillColor(ar, ag, ab);
      doc.rect(PAGE_MARGIN, y - 4, CONTENT_WIDTH, 7, "F");

      doc.setFont(FONT, "bold");
      setColor(doc, "#dc2626");
      doc.text(allergy.allergen, PAGE_MARGIN + 2, y);
      doc.setFont(FONT, "normal");
      setColor(doc, COLOR_GRAY);
      doc.text(
        `(${allergy.severity})`,
        PAGE_MARGIN + 2 + doc.getTextWidth(allergy.allergen + " "),
        y,
      );
      y += 5;
      if (allergy.reaction) {
        doc.setFontSize(8);
        writeWrappedText(
          `Reaction: ${allergy.reaction}`,
          PAGE_MARGIN + 2,
          CONTENT_WIDTH - 4,
          3.5,
        );
        doc.setFontSize(10);
      }
      y += 3;
    }
  }

  // ---- Active Problems ------------------------------------------------------
  if (data.problems.length > 0) {
    sectionHeading("Active Problems");

    doc.setFontSize(10);
    for (const problem of data.problems) {
      y = ensureSpace(doc, y, 8);
      doc.setFont(FONT, "normal");
      setColor(doc, COLOR_DARK);
      let text = `• ${problem.description}`;
      if (problem.onsetDate) text += ` (onset: ${problem.onsetDate})`;
      doc.text(text, PAGE_MARGIN + 2, y);
      doc.setFont(FONT, "italic");
      setColor(doc, COLOR_GRAY);
      doc.text(`[${problem.status}]`, PAGE_WIDTH - PAGE_MARGIN, y, {
        align: "right",
      });
      y += 6;
    }
  }

  // ---- Vaccination History --------------------------------------------------
  if (data.vaccinations.length > 0) {
    sectionHeading("Vaccination History");

    // Table header
    const vColName = PAGE_MARGIN;
    const vColDate = PAGE_MARGIN + CONTENT_WIDTH * 0.5;
    const vColNext = PAGE_WIDTH - PAGE_MARGIN;

    const [lr, lg, lb] = hexToRgb(COLOR_LIGHT_GRAY);
    doc.setFillColor(lr, lg, lb);
    doc.rect(PAGE_MARGIN, y - 4, CONTENT_WIDTH, 8, "F");
    doc.setFont(FONT, "bold");
    doc.setFontSize(9);
    setColor(doc, COLOR_DARK);
    doc.text("Vaccine", vColName + 2, y);
    doc.text("Date Given", vColDate, y);
    doc.text("Next Due", vColNext - 2, y, { align: "right" });
    y += 8;

    doc.setFont(FONT, "normal");
    for (const vax of data.vaccinations) {
      y = ensureSpace(doc, y, 7);
      setColor(doc, COLOR_DARK);
      doc.text(vax.name, vColName + 2, y);
      doc.text(vax.date, vColDate, y);
      setColor(doc, COLOR_GRAY);
      doc.text(vax.nextDue ?? "—", vColNext - 2, y, { align: "right" });
      y += 6;
    }
  }

  // ---- Recent SOAP Notes ----------------------------------------------------
  if (data.recentNotes.length > 0) {
    sectionHeading("Recent SOAP Notes");

    const notesToShow = data.recentNotes.slice(0, 5);
    for (const note of notesToShow) {
      y = ensureSpace(doc, y, 30);

      doc.setFont(FONT, "bold");
      doc.setFontSize(10);
      setColor(doc, COLOR_DARK);
      doc.text(
        note.imported
          ? `${note.date}  (Finalized imported record)`
          : `${note.date}  (Finalized)`,
        PAGE_MARGIN,
        y,
      );
      y += 6;

      doc.setFont(FONT, "normal");
      doc.setFontSize(8);
      setColor(doc, COLOR_GRAY);
      const attribution = note.imported
        ? `Imported by ${note.authorName ?? "Unknown clinician"}`
        : `Authored by ${note.authorName ?? "Unknown clinician"}; finalized by ${note.finalizerName ?? "Unknown clinician"}${note.finalizedAt ? ` on ${note.finalizedAt}` : ""}`;
      writeWrappedText(attribution, PAGE_MARGIN, CONTENT_WIDTH);
      y += 2;
      if (note.replacementForLabel) {
        doc.setFont(FONT, "bold");
        setColor(doc, COLOR_TEAL);
        writeWrappedText(
          `Signed replacement for retained ${note.replacementForLabel}`,
          PAGE_MARGIN,
          CONTENT_WIDTH,
        );
        y += 2;
      }

      doc.setFontSize(9);
      const soapSections: [string, string | undefined][] = [
        ["S: ", soapSectionText(note.subjective)],
        ["O: ", soapSectionText(note.objective)],
        ["A: ", soapSectionText(note.assessment)],
        ["P: ", soapSectionText(note.plan)],
      ];

      for (const [prefix, content] of soapSections) {
        if (!content) continue;
        y = ensureSpace(doc, y, 10);
        doc.setFont(FONT, "bold");
        setColor(doc, COLOR_TEAL);
        doc.text(prefix, PAGE_MARGIN + 4, y);
        doc.setFont(FONT, "normal");
        setColor(doc, COLOR_DARK);
        writeWrappedText(content, PAGE_MARGIN + 14, CONTENT_WIDTH - 14);
        y += 2;
      }

      for (const addendum of note.addenda ?? []) {
        y = ensureSpace(doc, y, 14);
        doc.setFont(FONT, "bold");
        setColor(doc, COLOR_TEAL);
        writeWrappedText(
          `Addendum - ${addendum.authorName}, ${addendum.createdAt}`,
          PAGE_MARGIN + 4,
          CONTENT_WIDTH - 8,
          5,
        );
        doc.setFont(FONT, "normal");
        setColor(doc, COLOR_DARK);
        writeWrappedText(
          soapSectionText(addendum.content),
          PAGE_MARGIN + 4,
          CONTENT_WIDTH - 8,
        );
        y += 2;
      }

      y += 4;
      drawLine(doc, y);
      y += 4;
    }
  }

  if (data.chartNotes !== undefined) {
    sectionHeading("Recent Chart Notes");
    doc.setFont(FONT, "normal");
    doc.setFontSize(9);
    setColor(doc, COLOR_GRAY);
    if (data.chartNotes === null) {
      writeWrappedText(
        "Chart notes are not included for this access level.",
        PAGE_MARGIN,
        CONTENT_WIDTH,
      );
    } else {
      if (data.chartNotes.hasMore) {
        writeWrappedText(
          "Showing the latest 25 chart notes. Earlier notes remain available in the patient chart.",
          PAGE_MARGIN,
          CONTENT_WIDTH,
        );
        y += 3;
      } else if (data.chartNotes.items.length === 0) {
        writeWrappedText(
          "No chart notes recorded.",
          PAGE_MARGIN,
          CONTENT_WIDTH,
        );
      }
      for (const note of data.chartNotes.items) {
        y = ensureSpace(doc, y, 20);
        doc.setFont(FONT, "bold");
        setColor(doc, COLOR_DARK);
        writeWrappedText(
          `${note.type} - ${note.date}`,
          PAGE_MARGIN,
          CONTENT_WIDTH,
          5,
        );
        doc.setFont(FONT, "normal");
        setColor(doc, COLOR_GRAY);
        writeWrappedText(
          `Authored by ${note.authorName}`,
          PAGE_MARGIN,
          CONTENT_WIDTH,
        );
        y += 2;
        setColor(doc, COLOR_DARK);
        // Chart notes are plain text: literal angle brackets are not HTML.
        writeWrappedText(note.content, PAGE_MARGIN + 4, CONTENT_WIDTH - 8);
        y += 6;
      }
    }
  }

  // Invalidated clinical content stays excluded, while its durable correction
  // evidence remains visible to a downstream clinician reviewing the summary.
  if ((data.recordCorrections?.length ?? 0) > 0) {
    sectionHeading("Record Corrections");
    for (const correction of data.recordCorrections ?? []) {
      y = ensureSpace(doc, y, 18);
      doc.setFont(FONT, "bold");
      doc.setFontSize(9);
      setColor(doc, COLOR_DARK);
      writeWrappedText(
        correction.recordLabel,
        PAGE_MARGIN + 4,
        CONTENT_WIDTH - 8,
      );
      doc.setFont(FONT, "normal");
      setColor(doc, COLOR_GRAY);
      writeWrappedText(
        `Entered in error by ${correction.correctedByName} on ${correction.correctedAt}`,
        PAGE_MARGIN + 4,
        CONTENT_WIDTH - 8,
      );
      setColor(doc, COLOR_DARK);
      writeWrappedText(
        `Reason: ${soapSectionText(correction.reason)}`,
        PAGE_MARGIN + 4,
        CONTENT_WIDTH - 8,
      );
      if (correction.replacementLabel) {
        doc.setFont(FONT, "bold");
        setColor(doc, COLOR_TEAL);
        writeWrappedText(
          `Signed replacement: ${correction.replacementLabel}`,
          PAGE_MARGIN + 4,
          CONTENT_WIDTH - 8,
        );
      }
      y += 3;
    }
  }

  // ---- Current Prescriptions ------------------------------------------------
  if (data.prescriptions.length > 0) {
    sectionHeading("Current Prescriptions");

    // Table header
    const pColMed = PAGE_MARGIN;
    const pColDose = PAGE_MARGIN + CONTENT_WIDTH * 0.35;
    const pColFreq = PAGE_MARGIN + CONTENT_WIDTH * 0.6;
    const pColStat = PAGE_WIDTH - PAGE_MARGIN;

    const [lr2, lg2, lb2] = hexToRgb(COLOR_LIGHT_GRAY);
    doc.setFillColor(lr2, lg2, lb2);
    doc.rect(PAGE_MARGIN, y - 4, CONTENT_WIDTH, 8, "F");
    doc.setFont(FONT, "bold");
    doc.setFontSize(9);
    setColor(doc, COLOR_DARK);
    doc.text("Medication", pColMed + 2, y);
    doc.text("Dosage", pColDose, y);
    doc.text("Frequency", pColFreq, y);
    doc.text("Status", pColStat - 2, y, { align: "right" });
    y += 8;

    doc.setFont(FONT, "normal");
    for (const rx of data.prescriptions) {
      y = ensureSpace(doc, y, 7);
      setColor(doc, COLOR_DARK);
      doc.text(rx.medication, pColMed + 2, y);
      doc.text(rx.dosage, pColDose, y);
      doc.text(rx.frequency, pColFreq, y);
      setColor(doc, COLOR_GRAY);
      doc.text(rx.status, pColStat - 2, y, { align: "right" });
      y += 6;
    }
  }

  // ---- Footer ---------------------------------------------------------------
  const pageCount = doc.getNumberOfPages();
  const generatedDate = data.generatedDate ?? formatGeneratedDateUtc();
  for (let i = 1; i <= pageCount; i++) {
    doc.setPage(i);
    const pageHeight = doc.internal.pageSize.getHeight();
    doc.setFont(FONT, "italic");
    doc.setFontSize(8);
    setColor(doc, COLOR_GRAY);
    doc.text(
      `Generated on ${generatedDate} — This document is for reference only`,
      PAGE_WIDTH / 2,
      pageHeight - 10,
      { align: "center" },
    );
    doc.text(
      `Page ${i} of ${pageCount}`,
      PAGE_WIDTH - PAGE_MARGIN,
      pageHeight - 10,
      {
        align: "right",
      },
    );
  }

  return doc;
}

// ---------------------------------------------------------------------------
// 4. Vaccination Certificate
// ---------------------------------------------------------------------------

export interface VaccinationCertificateData {
  practiceName: string;
  practiceAddress?: string;
  practicePhone?: string;
  practiceEmail?: string;
  patientName: string;
  species: string;
  breed?: string;
  sex?: string;
  dob?: string;
  color?: string;
  clientName: string;
  vaccineName: string;
  administeredAt: string;
  nextDueDate?: string;
  manufacturer?: string;
  lotNumber?: string;
  generatedDate?: string;
}

export function generateVaccinationCertificatePdf(
  data: VaccinationCertificateData,
): jsPDF {
  const doc = new jsPDF();
  let y = PAGE_MARGIN;

  doc.setFont(FONT, "bold");
  doc.setFontSize(20);
  setColor(doc, COLOR_TEAL);
  const practiceLines = doc.splitTextToSize(identityText(data.practiceName) || "Veterinary Practice", CONTENT_WIDTH);
  for (const line of practiceLines) {
    y = ensureSpace(doc, y, 8);
    doc.text(line, PAGE_MARGIN, y);
    y += 8;
  }

  doc.setFont(FONT, "normal");
  doc.setFontSize(9);
  setColor(doc, COLOR_GRAY);
  for (const contact of [data.practiceAddress, data.practicePhone, data.practiceEmail]) {
    if (!contact) continue;
    for (const line of doc.splitTextToSize(identityText(contact), CONTENT_WIDTH)) {
      y = ensureSpace(doc, y, 4);
      doc.text(line, PAGE_MARGIN, y);
      y += 4;
    }
  }

  y = ensureSpace(doc, y, 25);
  doc.setFont(FONT, "bold");
  doc.setFontSize(16);
  setColor(doc, COLOR_DARK);
  y += 6;
  doc.text("VACCINATION CERTIFICATE", PAGE_MARGIN, y);
  y += 9;
  drawLine(doc, y);
  y += 10;

  doc.setFont(FONT, "normal");
  doc.setFontSize(10);
  const patientLines: string[] = [
    data.patientName,
    [data.breed, data.species].filter(Boolean).join(" / "),
    data.sex,
    data.dob ? `DOB: ${data.dob}` : undefined,
    data.color ? `Color: ${data.color}` : undefined,
  ].filter((value): value is string => Boolean(value)).flatMap(value => doc.splitTextToSize(identityText(value), CONTENT_WIDTH / 2 - 6));
  const ownerLines: string[] = doc.splitTextToSize(identityText(data.clientName), CONTENT_WIDTH / 2 - 6);
  const identityHeading = () => {
    y = ensureSpace(doc, y, 12);
    doc.setFont(FONT, "bold");
    doc.setFontSize(12);
    setColor(doc, COLOR_TEAL);
    doc.text("Patient", PAGE_MARGIN, y);
    doc.text("Owner", PAGE_MARGIN + CONTENT_WIDTH / 2, y);
    y += 6;
    doc.setFont(FONT, "normal");
    doc.setFontSize(10);
    setColor(doc, COLOR_DARK);
  };
  identityHeading();
  for (let index = 0; index < Math.max(patientLines.length, ownerLines.length); index++) {
    const next = ensureSpace(doc, y, 5);
    if (next !== y) { y = next; identityHeading(); }
    if (patientLines[index]) doc.text(patientLines[index]!, PAGE_MARGIN, y);
    if (ownerLines[index]) doc.text(ownerLines[index]!, PAGE_MARGIN + CONTENT_WIDTH / 2, y);
    y += 5;
  }
  y += 10;

  const rows: [string, string | undefined][] = [
    ["Vaccine", data.vaccineName],
    ["Administered", data.administeredAt],
    ["Next due", data.nextDueDate],
    ["Manufacturer", data.manufacturer],
    ["Lot number", data.lotNumber],
  ];
  const wrappedRows = rows.filter((row): row is [string, string] => Boolean(row[1]))
    .map(([label, value]) => [label, doc.splitTextToSize(identityText(value), CONTENT_WIDTH - 36) as string[]] as const);
  // Keep the heading and its first complete row together.
  y = ensureSpace(doc, y, 6 + (wrappedRows[0]?.[1].length ?? 1) * 5 + 2);
  doc.setFont(FONT, "bold");
  doc.setFontSize(12);
  setColor(doc, COLOR_TEAL);
  doc.text("Vaccination Record", PAGE_MARGIN, y);
  y += 6;
  doc.setFontSize(10);
  for (const [label, lines] of wrappedRows) {
    y = ensureSpace(doc, y, lines.length * 5 + 2);
    doc.setFont(FONT, "bold");
    setColor(doc, COLOR_DARK);
    doc.text(`${label}:`, PAGE_MARGIN, y);
    doc.setFont(FONT, "normal");
    doc.text(lines, PAGE_MARGIN + 36, y);
    y += lines.length * 5 + 2;
  }

  doc.setFont(FONT, "normal");
  doc.setFontSize(9);
  setColor(doc, COLOR_GRAY);
  const note = doc.splitTextToSize(
    "This certificate reflects the vaccination record currently available in the client portal.", CONTENT_WIDTH);
  y = ensureSpace(doc, y, 16 + note.length * 4);
  y += 8;
  drawLine(doc, y);
  y += 8;
  doc.text(note, PAGE_MARGIN, y);

  const generatedDate = data.generatedDate ?? formatGeneratedDateUtc();
  const pageHeight = doc.internal.pageSize.getHeight();
  const count = doc.getNumberOfPages();
  for (let page = 1; page <= count; page++) {
    doc.setPage(page);
    doc.setFont(FONT, "italic");
    doc.setFontSize(8);
    setColor(doc, COLOR_GRAY);
    doc.text(`Generated on ${generatedDate}`, PAGE_MARGIN, pageHeight - 10);
    doc.text(`Page ${page} of ${count}`, PAGE_WIDTH - PAGE_MARGIN, pageHeight - 10, { align: "right" });
  }
  return doc;
}

export interface StaffVaccinationCertificateData {
  certificateId: string;
  generatedDate: string;
  practice: {
    name: string;
    address?: string | null;
    phone?: string | null;
    email?: string | null;
  };
  owner: {
    name: string;
    address?: string | null;
    phone?: string | null;
  };
  patient: {
    name: string;
    species: string;
    breed?: string | null;
    sex?: string | null;
    dob?: string | null;
    color?: string | null;
    microchipNumber?: string | null;
    weightKg?: string | null;
  };
  vaccinations: Array<{
    vaccineName: string;
    productName?: string | null;
    administeredAt: string;
    nextDueDate?: string | null;
    manufacturer?: string | null;
    lotNumber?: string | null;
    administeredByName?: string | null;
  }>;
}

export interface RabiesVaccinationCertificateData extends Omit<
  StaffVaccinationCertificateData,
  "vaccinations"
> {
  vaccination: {
    vaccineName: string;
    productName: string;
    manufacturer: string;
    lotNumber: string;
    productExpirationDate: string;
    doseType: "initial" | "booster";
    licensedDurationMonths: number;
    rabiesTagNumber?: string | null;
    administeredAt: string;
    nextDueDate: string;
    administeredByName?: string | null;
    veterinarianName: string;
    veterinarianLicenseNumber: string;
  };
}

function drawCertificateHeader(
  doc: jsPDF,
  data: Pick<StaffVaccinationCertificateData, "practice" | "certificateId">,
  title: string,
): number {
  let y = PAGE_MARGIN;
  drawPawMark(doc, PAGE_MARGIN, y - 5, 13);
  doc.setFont(FONT, "bold");
  doc.setFontSize(18);
  setColor(doc, COLOR_TEAL);
  const practiceNameLines = doc.splitTextToSize(
    data.practice.name || "Veterinary Practice",
    CONTENT_WIDTH - 18,
  );
  doc.text(practiceNameLines, PAGE_MARGIN + 18, y);
  y += Math.max(practiceNameLines.length, 1) * 6;
  doc.setFont(FONT, "normal");
  doc.setFontSize(8);
  setColor(doc, COLOR_GRAY);
  const practiceLines = [
    data.practice.address,
    [data.practice.phone, data.practice.email].filter(Boolean).join(" • "),
  ].filter(Boolean) as string[];
  if (practiceLines.length > 0) {
    doc.text(practiceLines, PAGE_MARGIN + 18, y);
  }
  y += Math.max(practiceLines.length, 1) * 4 + 5;

  doc.setFont(FONT, "bold");
  doc.setFontSize(15);
  setColor(doc, COLOR_DARK);
  doc.text(title, PAGE_MARGIN, y);
  doc.setFont(FONT, "normal");
  doc.setFontSize(8);
  setColor(doc, COLOR_GRAY);
  doc.text(
    `Certificate ID: ${data.certificateId}`,
    PAGE_WIDTH - PAGE_MARGIN,
    y,
    { align: "right" },
  );
  y += 6;
  drawLine(doc, y);
  return y + 8;
}

function drawCertificateIdentity(
  doc: jsPDF,
  data: Pick<StaffVaccinationCertificateData, "owner" | "patient">,
  y: number,
): number {
  const rightX = PAGE_MARGIN + CONTENT_WIDTH / 2 + 4;
  doc.setFont(FONT, "bold");
  doc.setFontSize(11);
  setColor(doc, COLOR_TEAL);
  doc.text("Patient", PAGE_MARGIN, y);
  doc.text("Owner", rightX, y);
  y += 5;

  const patientLines = [
    data.patient.name,
    [data.patient.species, data.patient.breed].filter(Boolean).join(" / "),
    data.patient.sex ? `Sex: ${data.patient.sex}` : undefined,
    data.patient.dob ? `DOB: ${data.patient.dob}` : undefined,
    data.patient.color ? `Color/markings: ${data.patient.color}` : undefined,
    data.patient.microchipNumber
      ? `Microchip: ${data.patient.microchipNumber}`
      : undefined,
    data.patient.weightKg ? `Weight: ${data.patient.weightKg} kg` : undefined,
  ].filter(Boolean) as string[];
  const ownerLines = [
    data.owner.name,
    ...(data.owner.address?.split("\n") ?? []),
    data.owner.phone ? `Phone: ${data.owner.phone}` : undefined,
  ].filter(Boolean) as string[];
  doc.setFont(FONT, "normal");
  doc.setFontSize(9);
  setColor(doc, COLOR_DARK);
  doc.text(patientLines, PAGE_MARGIN, y);
  doc.text(ownerLines, rightX, y);
  return y + Math.max(patientLines.length, ownerLines.length, 1) * 4.5 + 8;
}

function drawCertificateFooter(
  doc: jsPDF,
  certificateId: string,
  generatedDate: string,
): void {
  const pageCount = doc.getNumberOfPages();
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page);
    const pageHeight = doc.internal.pageSize.getHeight();
    doc.setFont(FONT, "italic");
    doc.setFontSize(7.5);
    setColor(doc, COLOR_GRAY);
    doc.text(
      `Generated ${generatedDate} • Certificate ${certificateId}`,
      PAGE_MARGIN,
      pageHeight - 9,
    );
    doc.text(
      `Page ${page} of ${pageCount}`,
      PAGE_WIDTH - PAGE_MARGIN,
      pageHeight - 9,
      {
        align: "right",
      },
    );
  }
}

export function generateVaccinationHistoryCertificatePdf(
  data: StaffVaccinationCertificateData,
): jsPDF {
  const doc = new jsPDF();
  let y = drawCertificateHeader(doc, data, "VACCINATION CERTIFICATE");
  y = drawCertificateIdentity(doc, data, y);

  doc.setFont(FONT, "bold");
  doc.setFontSize(11);
  setColor(doc, COLOR_TEAL);
  doc.text("Vaccination history", PAGE_MARGIN, y);
  y += 6;

  const columns = [PAGE_MARGIN, 64, 94, 121, 148];
  const widths = [42, 28, 25, 25, 42];
  const drawTableHeader = (headerY: number) => {
    const headings = [
      "Vaccine / product",
      "Given",
      "Next due",
      "Lot",
      "Administered by",
    ];
    doc.setFillColor(...hexToRgb(COLOR_LIGHT_GRAY));
    doc.rect(PAGE_MARGIN, headerY - 4, CONTENT_WIDTH, 7, "F");
    doc.setFont(FONT, "bold");
    doc.setFontSize(7.5);
    setColor(doc, COLOR_DARK);
    headings.forEach((heading, index) =>
      doc.text(heading, columns[index]!, headerY),
    );
    return headerY + 6;
  };
  y = drawTableHeader(y);

  doc.setFontSize(8);
  for (const vaccination of data.vaccinations) {
    const rowCells = [
      [vaccination.vaccineName, vaccination.productName]
        .filter(Boolean)
        .join(" / "),
      vaccination.administeredAt,
      vaccination.nextDueDate || "—",
      vaccination.lotNumber || "—",
      vaccination.administeredByName || "—",
    ];
    const wrapped = rowCells.map((value, index) =>
      doc.splitTextToSize(value, widths[index]!),
    );
    const rowHeight =
      Math.max(...wrapped.map((lines) => lines.length), 1) * 3.8 + 3;
    if (y + rowHeight + 3 > doc.internal.pageSize.getHeight() - 20) {
      doc.addPage();
      y = PAGE_MARGIN;
      doc.setFont(FONT, "bold");
      doc.setFontSize(11);
      setColor(doc, COLOR_TEAL);
      doc.text("Vaccination history (continued)", PAGE_MARGIN, y);
      doc.setFont(FONT, "normal");
      doc.setFontSize(8);
      setColor(doc, COLOR_GRAY);
      doc.text(
        `Certificate ID: ${data.certificateId}`,
        PAGE_WIDTH - PAGE_MARGIN,
        y,
        { align: "right" },
      );
      y += 6;
      drawLine(doc, y);
      y = drawTableHeader(y + 8);
    }
    doc.setFont(FONT, "normal");
    setColor(doc, COLOR_DARK);
    wrapped.forEach((lines, index) => doc.text(lines, columns[index]!, y));
    y += rowHeight;
    drawLine(doc, y - 2);
  }

  y = ensureSpace(doc, y + 5, 14);
  doc.setFont(FONT, "normal");
  doc.setFontSize(8);
  setColor(doc, COLOR_GRAY);
  doc.text(
    doc.splitTextToSize(
      "This document is a record of vaccinations entered in the patient's chart as of the generated date.",
      CONTENT_WIDTH,
    ),
    PAGE_MARGIN,
    y,
  );
  drawCertificateFooter(doc, data.certificateId, data.generatedDate);
  return doc;
}

export function generateRabiesVaccinationCertificatePdf(
  data: RabiesVaccinationCertificateData,
): jsPDF {
  const doc = new jsPDF();
  let y = drawCertificateHeader(doc, data, "RABIES VACCINATION CERTIFICATE");
  y = drawCertificateIdentity(doc, data, y);

  doc.setFont(FONT, "bold");
  doc.setFontSize(11);
  setColor(doc, COLOR_TEAL);
  doc.text("Rabies vaccination", PAGE_MARGIN, y);
  y += 6;

  const durationLabel =
    data.vaccination.licensedDurationMonths % 12 === 0
      ? `${data.vaccination.licensedDurationMonths / 12} year`
      : `${data.vaccination.licensedDurationMonths} months`;
  const details: Array<[string, string]> = [
    ["Vaccine", data.vaccination.vaccineName],
    ["Product", data.vaccination.productName],
    ["Manufacturer", data.vaccination.manufacturer],
    ["Lot number", data.vaccination.lotNumber],
    ["Product expiration", data.vaccination.productExpirationDate],
    ["Dose", data.vaccination.doseType === "initial" ? "Initial" : "Booster"],
    ["Licensed duration", durationLabel],
    ["Date administered", data.vaccination.administeredAt],
    ["Next due", data.vaccination.nextDueDate],
    [
      "Rabies tag",
      data.vaccination.rabiesTagNumber ||
        "Not assigned (microchip listed above)",
    ],
    ["Administered by", data.vaccination.administeredByName || "Not recorded"],
  ];
  const half = Math.ceil(details.length / 2);
  const rightX = PAGE_MARGIN + CONTENT_WIDTH / 2 + 4;
  const drawDetailsColumn = (
    rows: Array<[string, string]>,
    x: number,
    startY: number,
  ) => {
    let columnY = startY;
    rows.forEach(([label, value]) => {
      doc.setFont(FONT, "bold");
      doc.setFontSize(7.5);
      setColor(doc, COLOR_GRAY);
      doc.text(label.toUpperCase(), x, columnY);
      columnY += 3.8;
      doc.setFont(FONT, "normal");
      doc.setFontSize(9);
      setColor(doc, COLOR_DARK);
      const lines = doc.splitTextToSize(value, CONTENT_WIDTH / 2 - 8);
      doc.text(lines, x, columnY);
      columnY += Math.max(lines.length, 1) * 4 + 3;
    });
    return columnY;
  };
  y = Math.max(
    drawDetailsColumn(details.slice(0, half), PAGE_MARGIN, y),
    drawDetailsColumn(details.slice(half), rightX, y),
  );

  y = ensureSpace(doc, y + 6, 40);
  drawLine(doc, y);
  y += 8;
  doc.setFont(FONT, "bold");
  doc.setFontSize(10);
  setColor(doc, COLOR_DARK);
  doc.text(data.vaccination.veterinarianName, PAGE_MARGIN, y);
  doc.setFont(FONT, "normal");
  doc.setFontSize(8.5);
  doc.text(
    `Veterinarian • License ${data.vaccination.veterinarianLicenseNumber}`,
    PAGE_MARGIN,
    y + 5,
  );
  doc.line(PAGE_MARGIN + 94, y + 4, PAGE_WIDTH - PAGE_MARGIN, y + 4);
  doc.setFontSize(7.5);
  setColor(doc, COLOR_GRAY);
  doc.text("Veterinarian signature", PAGE_MARGIN + 94, y + 8);

  y += 18;
  doc.setFont(FONT, "bold");
  doc.setFontSize(8);
  setColor(doc, COLOR_DARK);
  doc.text(
    "Routine vaccination record — not a travel health certificate",
    PAGE_MARGIN,
    y,
  );
  doc.setFont(FONT, "normal");
  doc.setFontSize(7.5);
  setColor(doc, COLOR_GRAY);
  doc.text(
    doc.splitTextToSize(
      "A handwritten veterinarian signature may be required by the receiving authority. Travel and import documents can require separate accreditation, endorsement, and submission workflows.",
      CONTENT_WIDTH,
    ),
    PAGE_MARGIN,
    y + 4,
  );
  drawCertificateFooter(doc, data.certificateId, data.generatedDate);
  return doc;
}

// ---------------------------------------------------------------------------
// 5. Generic Report PDF
// ---------------------------------------------------------------------------

export type ReportPdfCell = string | number | null | undefined;

export interface ReportPdfData {
  title: string;
  subtitle?: string;
  columns: string[];
  rows: ReportPdfCell[][];
  emptyMessage?: string;
  generatedDate?: string;
}

export function generateReportPdf(data: ReportPdfData): jsPDF {
  const doc = new jsPDF({
    orientation: data.columns.length > 4 ? "landscape" : "portrait",
  });
  const margin = 16;
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const contentWidth = pageWidth - margin * 2;
  const colWidth = contentWidth / Math.max(data.columns.length, 1);
  let y = margin;

  function addPageIfNeeded(needed: number) {
    if (y + needed <= pageHeight - 18) return;
    doc.addPage();
    y = margin;
    drawTableHeader();
  }

  function drawTableHeader() {
    const [r, g, b] = hexToRgb(COLOR_LIGHT_GRAY);
    doc.setFillColor(r, g, b);
    doc.rect(margin, y - 4, contentWidth, 8, "F");
    doc.setFont(FONT, "bold");
    doc.setFontSize(8);
    setColor(doc, COLOR_DARK);
    data.columns.forEach((column, index) => {
      doc.text(column, margin + index * colWidth + 2, y);
    });
    y += 8;
  }

  doc.setFont(FONT, "bold");
  doc.setFontSize(18);
  setColor(doc, COLOR_TEAL);
  doc.text(data.title, margin, y);
  y += 7;

  if (data.subtitle) {
    doc.setFont(FONT, "normal");
    doc.setFontSize(9);
    setColor(doc, COLOR_GRAY);
    doc.text(data.subtitle, margin, y);
    y += 5;
  }

  const [reportLineR, reportLineG, reportLineB] = hexToRgb(COLOR_LIGHT_GRAY);
  doc.setDrawColor(reportLineR, reportLineG, reportLineB);
  doc.setLineWidth(0.5);
  doc.line(margin, y, pageWidth - margin, y);
  y += 8;

  if (data.rows.length === 0) {
    doc.setFont(FONT, "italic");
    doc.setFontSize(10);
    setColor(doc, COLOR_GRAY);
    doc.text(data.emptyMessage ?? "No report data available.", margin, y);
  } else {
    drawTableHeader();
    doc.setFont(FONT, "normal");
    doc.setFontSize(8);

    for (const row of data.rows) {
      const cellLines = data.columns.map((_, index) =>
        doc.splitTextToSize(String(row[index] ?? ""), colWidth - 4),
      );
      const rowHeight =
        Math.max(...cellLines.map((lines) => lines.length), 1) * 4 + 4;
      addPageIfNeeded(rowHeight);
      setColor(doc, COLOR_DARK);
      cellLines.forEach((lines, index) => {
        doc.text(lines, margin + index * colWidth + 2, y);
      });
      y += rowHeight;
    }
  }

  const generatedDate = data.generatedDate ?? formatGeneratedDateUtc();
  const pageCount = doc.getNumberOfPages();
  for (let i = 1; i <= pageCount; i++) {
    doc.setPage(i);
    doc.setFont(FONT, "italic");
    doc.setFontSize(8);
    setColor(doc, COLOR_GRAY);
    doc.text(`Generated on ${generatedDate}`, pageWidth / 2, pageHeight - 8, {
      align: "center",
    });
    doc.text(`Page ${i} of ${pageCount}`, pageWidth - margin, pageHeight - 8, {
      align: "right",
    });
  }

  return doc;
}

// ---------------------------------------------------------------------------
// 6. Discharge Instructions
// ---------------------------------------------------------------------------

export interface DischargeInstructionsData {
  publicationLabel?: string;
  practiceName: string;
  practicePhone?: string;
  practiceEmail?: string;
  patientName: string;
  species: string;
  clientName: string;
  visitDate: string;
  doctorName?: string;
  diagnosis?: string;
  medications: Array<{
    name: string;
    dosage: string;
    frequency: string;
    instructions?: string;
  }>;
  instructions: string[];
  followUpDate?: string;
  followUpNotes?: string;
  restrictions?: string[];
  emergencyNotes?: string;
}

export function generateDischargeInstructions(data: DischargeInstructionsData): jsPDF {
  const doc = new jsPDF();
  const bottom = doc.internal.pageSize.getHeight() - 28;
  let y = PAGE_MARGIN;
  const header = () => {
    doc.setFont(FONT, "bold"); doc.setFontSize(11); setColor(doc, COLOR_TEAL);
    const clinicLines = doc.splitTextToSize(identityText(data.practiceName) || "Veterinary Practice", CONTENT_WIDTH);
    doc.text(clinicLines, PAGE_MARGIN, PAGE_MARGIN);
    y = PAGE_MARGIN + clinicLines.length * 5;
    doc.setFont(FONT, "normal"); doc.setFontSize(9); setColor(doc, COLOR_DARK);
    const identity = doc.splitTextToSize(`Patient: ${identityText(data.patientName)}${data.species ? ` (${identityText(data.species)})` : ""} | Owner: ${identityText(data.clientName)}`, CONTENT_WIDTH);
    doc.text(identity, PAGE_MARGIN, y); y += identity.length * 4.5;
    if (data.publicationLabel) { doc.text(identityText(data.publicationLabel), PAGE_MARGIN, y); y += 5; }
    drawLine(doc, y); y += 8;
  };
  const space = (height: number) => {
    if (y + height <= bottom) return;
    const font = doc.getFont(); const size = doc.getFontSize(); const color = doc.getTextColor();
    doc.addPage(); header(); doc.setFont(font.fontName, font.fontStyle); doc.setFontSize(size); doc.setTextColor(color);
  };
  const paragraph = (text: string, indent = 0) => {
    const lines: string[] = doc.splitTextToSize(text, CONTENT_WIDTH - indent);
    for (const line of lines) { space(5); doc.text(line, PAGE_MARGIN + indent, y); y += 5; }
    y += 2;
  };
  const heading = (text: string, warning = false) => {
    space(18); y += 3; doc.setFont(FONT, "bold"); doc.setFontSize(12);
    setColor(doc, warning ? "#b91c1c" : COLOR_DARK); paragraph(text);
    doc.setFont(FONT, "normal"); doc.setFontSize(10); setColor(doc, COLOR_DARK);
  };
  header();
  doc.setFont(FONT, "bold"); doc.setFontSize(18); paragraph("DISCHARGE INSTRUCTIONS");
  doc.setFont(FONT, "normal"); doc.setFontSize(10);
  paragraph(`Visit: ${data.visitDate}`);
  if (data.doctorName) paragraph(`Clinician: ${data.doctorName}`);
  if (data.practicePhone) paragraph(`Clinic phone: ${data.practicePhone}`);
  if (data.practiceEmail) paragraph(`Clinic email: ${data.practiceEmail}`);
  if (data.diagnosis) { heading("Diagnosis"); paragraph(data.diagnosis); }
  if (data.medications.length) {
    heading("Medications");
    for (const med of data.medications) {
      space(15); doc.setFont(FONT, "bold"); paragraph(`${med.name} — ${med.dosage}`, 4);
      doc.setFont(FONT, "normal"); paragraph(`Frequency: ${med.frequency}`, 4);
      if (med.instructions) paragraph(med.instructions, 4);
      y += 2;
    }
  }
  if (data.instructions.length) { heading("Care Instructions"); for (const instruction of data.instructions) paragraph(`• ${instruction}`, 4); }
  if (data.restrictions?.length) { heading("Restrictions"); for (const restriction of data.restrictions) paragraph(`• ${restriction}`, 4); }
  if (data.followUpDate || data.followUpNotes) {
    heading("Follow-Up");
    if (data.followUpDate) paragraph(data.followUpDate, 4);
    if (data.followUpNotes) paragraph(data.followUpNotes, 4);
  }
  if (data.emergencyNotes) { heading("WHEN TO SEEK EMERGENCY CARE", true); paragraph(data.emergencyNotes); }
  const total = doc.getNumberOfPages();
  for (let page = 1; page <= total; page++) {
    doc.setPage(page); doc.setFont(FONT, "normal"); doc.setFontSize(8); setColor(doc, COLOR_GRAY);
    doc.text(data.practicePhone ? `Clinic: ${identityText(data.practicePhone)}` : "Questions or concerns? Please contact your clinic.", PAGE_MARGIN, bottom + 10);
    doc.text(`Page ${page} of ${total}`, PAGE_WIDTH - PAGE_MARGIN, bottom + 10, { align: "right" });
  }
  return doc;
}
