import type { Locator, Page } from "@playwright/test";

/**
 * Every screenshot the guides use. Each shot opens a screen in the seeded
 * demo clinic, gets it into the right state, and names the parts the guides
 * point at. The capture run records where each named part sits, so callouts
 * follow the real interface instead of hand-placed coordinates.
 */

export interface Target {
  /** Find the element. */
  find: (page: Page) => Locator;
  /** Measure the closest ancestor matching this selector instead (a card, a row). */
  closest?: string;
}

export interface ShotDefinition {
  id: string;
  path: string;
  /** Put the screen into the state the guide describes. */
  prepare?: (page: Page) => Promise<void>;
  /** Scroll this target into view before capturing. */
  scrollTo?: string;
  targets: Record<string, Target>;
}

const role =
  (r: Parameters<Page["getByRole"]>[0], name: string | RegExp, exact = true) =>
  (page: Page) =>
    page.getByRole(r, { name, exact: typeof name === "string" ? exact : undefined }).first();
const text = (value: string | RegExp) => (page: Page) => page.getByText(value).first();
const css = (selector: string) => (page: Page) => page.locator(selector).first();
const nav = (label: string): Target => ({ find: (page) => page.locator("aside, nav").getByRole("link", { name: label, exact: true }).first() });
const card = (heading: string | RegExp): Target => ({
  find: (page) => page.getByRole("heading", { name: heading }).first(),
  closest: "section, [class*='rounded-xl'], [class*='rounded-lg']",
});

/** The file picker in the Add a patient document form (photo capture has its own). */
const uploadInput = (page: Page) =>
  page.getByRole("heading", { name: "Add a patient document" }).locator("xpath=ancestor::div[contains(@class,'rounded')][1]").locator("input[type=file]").first();

async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(600);
}

/** Open a patient chart by name from the patient list. */
async function openPatient(page: Page, name: string) {
  // The list isn't in name order, so search rather than hoping the pet is on page one.
  await page.getByPlaceholder(/Search patients/).fill(name);
  await page.waitForTimeout(800);
  await settle(page);
  const href = await page.getByRole("link", { name, exact: true }).first().getAttribute("href");
  if (!href) throw new Error(`No patient link for ${name}`);
  await page.goto(href);
  await settle(page);
}

/** Open the first appointment on today's schedule whose popover offers this action. */
async function openAppointmentWith(page: Page, action: string) {
  const blocks = page.locator("main button").filter({ hasNotText: /^(Today|Day|Week|Month|New Appointment|Add to your calendar)$/ });
  const count = await blocks.count();
  for (let i = 0; i < count; i++) {
    const block = blocks.nth(i);
    const label = ((await block.getAttribute("aria-label")) ?? (await block.innerText())).trim();
    if (!label || /date range/i.test(label)) continue;
    if (!(await block.click({ timeout: 3_000 }).then(() => true, () => false))) continue;
    const dialog = page.getByRole("dialog");
    await dialog.waitFor({ timeout: 3_000 }).catch(() => {});
    if (await dialog.getByRole("button", { name: action, exact: true }).count()) return;
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden", timeout: 3_000 }).catch(() => {});
  }
  throw new Error(`No appointment today offers "${action}"`);
}

/** Open the first appointment today whose details start with this status. */
async function openAppointmentWhere(page: Page, status: RegExp) {
  const blocks = page.locator("main button");
  const count = await blocks.count();
  for (let i = 0; i < count; i++) {
    const block = blocks.nth(i);
    const label = ((await block.getAttribute("aria-label")) ?? (await block.innerText())).trim();
    if (!label || /^(Today|Day|Week|Month|New Appointment|Add to your calendar)$/.test(label) || /date range/i.test(label)) continue;
    if (!(await block.click({ timeout: 3_000 }).then(() => true, () => false))) continue;
    const dialog = page.getByRole("dialog");
    await dialog.waitFor({ timeout: 3_000 }).catch(() => {});
    if (status.test(await dialog.innerText().catch(() => ""))) return;
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden", timeout: 3_000 }).catch(() => {});
  }
  throw new Error(`No appointment today matches ${status}`);
}

async function openVisit(page: Page, action = "In Exam") {
  await openAppointmentWith(page, action);
  const href = await page.getByRole("link", { name: "Open visit" }).getAttribute("href");
  if (!href) throw new Error("No visit link");
  await page.goto(href);
  await settle(page);
}

/** Open the visit page of a pet who is already in the exam. */
async function openExamVisit(page: Page) {
  // A pet already in the exam: its popover links to the closeout instead.
  await openAppointmentWhere(page, /^\s*In Exam/);
  const href = await page.getByRole("link", { name: "Review closeout" }).getAttribute("href");
  await page.goto(href!.split("#")[0]!);
  await settle(page);
}

/** A link inside the visit's Clinical work card (the header has a SOAP link too). */
const clinicalLink = (name: string | RegExp) => (page: Page) =>
  page.locator("div.rounded-lg, section").filter({ has: page.getByRole("heading", { name: "Clinical work" }) }).last().getByRole("link", { name }).first();

const column = (label: string) => (page: Page) =>
  page.locator("div.rounded-lg.border").filter({ has: page.getByRole("heading", { name: label, exact: true }) }).first();

async function expandInvoice(page: Page, status: string) {
  await page.locator("tbody tr").filter({ hasText: status }).first().locator("td").first().click();
  await page.waitForTimeout(800);
}

async function openSettings(page: Page, section: string) {
  await page.locator("main").getByRole("button", { name: section, exact: true }).first().click();
  await settle(page);
}

/** The ready-made form the Forms shots publish and send. */
const FORM_NAME = "New client and pet";
/** The owner who sends it. Not a seeded client, so filing offers a new one. */
const FORM_OWNER = { first: "Jordan", last: "Rivera", pet: "Biscuit" };

/**
 * Open the builder for the published "New client and pet" form, creating it
 * from the ready-made form and publishing it the first time.
 */
async function openLiveForm(page: Page) {
  await page.goto("/forms?tab=forms");
  await settle(page);
  const existing = page.locator("main a[href^='/forms/']").filter({ hasText: FORM_NAME }).first();
  if (await existing.count()) {
    await page.goto((await existing.getAttribute("href"))!);
  } else {
    await page.locator("main").getByRole("button", { name: "New form", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^${FORM_NAME}`) }).click();
    await page.waitForURL(/\/forms\/[0-9a-f-]{36}$/);
  }
  await settle(page);
  const publish = page.getByRole("button", { name: /^(Publish|Reopen)$/ });
  if (await publish.isVisible().catch(() => false)) {
    await publish.click();
    await page.getByTestId("form-link").waitFor();
    await settle(page);
  }
}

/** Send one owner submission through the form's public link, unless the inbox already has it. */
async function ensureSubmission(page: Page) {
  await page.goto("/forms");
  await settle(page);
  if (await page.locator("main").getByRole("link", { name: new RegExp(`${FORM_OWNER.first} ${FORM_OWNER.last}`) }).count()) return;
  await openLiveForm(page);
  const link = (await page.getByTestId("form-link").innerText()).trim();
  const owner = await page.context().newPage();
  try {
    await owner.goto(link);
    await owner.getByLabel("First name").fill(FORM_OWNER.first);
    await owner.getByLabel("Last name").fill(FORM_OWNER.last);
    await owner.getByLabel("Mobile phone").fill("(555) 010-4477");
    await owner.getByLabel("Email").fill("jordan.rivera@example.com");
    await owner.getByLabel("Pet's name").first().fill(FORM_OWNER.pet);
    await owner.getByLabel("Species").first().selectOption({ label: "Dog" });
    await owner.getByLabel("Breed").first().fill("Beagle mix");
    await owner.getByLabel("Sex").first().selectOption({ label: "Male, neutered" });
    await owner.getByLabel("Approximate weight").first().fill("24");
    await owner.getByLabel("Current medications or supplements").first().fill("Monthly heartworm chew");
    await owner.getByLabel("Known allergies or reactions").first().fill("None we know of");
    await owner.getByLabel("What brings you in?").fill("New patient exam and his yearly vaccines.");
    await owner.getByLabel("How did you hear about us?").selectOption({ label: "Friend or family" });
    // The form refuses sends faster than a person could fill it in.
    await owner.waitForTimeout(3_500);
    await owner.getByRole("button", { name: "Send", exact: true }).click();
    await owner.getByRole("heading", { level: 1 }).filter({ hasNotText: "Welcome to our clinic" }).waitFor();
  } finally {
    await owner.close();
  }
}

/** Open the owner's submission from the Forms inbox. */
async function openSubmission(page: Page) {
  await ensureSubmission(page);
  await page.goto("/forms");
  await settle(page);
  await page.locator("main").getByRole("link", { name: new RegExp(`${FORM_OWNER.first} ${FORM_OWNER.last}`) }).first().click();
  await page.getByRole("heading", { name: "File to a client" }).waitFor();
  await settle(page);
}

/** A photo of a filled-in paper copy: the form's own print page, with a few answers written in. */
async function paperScan(page: Page) {
  const href = page.url().replace(/\/forms\/([0-9a-f-]{36})$/, "/print/forms/$1");
  const sheet = await page.context().newPage();
  try {
    await sheet.setViewportSize({ width: 820, height: 1060 });
    await sheet.goto(href);
    await sheet.getByRole("heading", { level: 1 }).waitFor();
    await sheet.evaluate(() => {
      const answers: Record<string, string> = {
        "First name": "Sam",
        "Last name": "Okafor",
        "Mobile phone": "555 010 3381",
        Email: "sam.okafor@example.com",
        "Pet's name": "Pepper",
        Breed: "Tabby",
      };
      document.querySelector("main > div")?.remove(); // the Print button
      for (const label of document.querySelectorAll("main p.text-sm.font-medium")) {
        const name = (label.textContent ?? "").replace(/\s*\*$/, "");
        const value = answers[name];
        if (!value) continue;
        delete answers[name]; // only the first pet
        const field = label.parentElement as HTMLElement;
        field.style.position = "relative";
        const ink = document.createElement("span");
        ink.textContent = value;
        ink.style.cssText = "position:absolute;left:14px;bottom:2px;font:22px 'Bradley Hand','Segoe Print',cursive;color:#1e3a8a;transform:rotate(-1deg)";
        field.append(ink);
      }
    });
    return await sheet.screenshot({ type: "jpeg", quality: 85 });
  } finally {
    await sheet.close();
  }
}

/**
 * Scroll the app's content area so this element sits near the top. The
 * capture's own scrollTo also scrolls the page around the app frame, which
 * leaves a blank band under the sidebar on these long pages.
 */
async function scrollContentTo(page: Page, selector: string) {
  await page.locator(selector).first().evaluate((el) => {
    let scroller = el.parentElement;
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
    window.scrollTo(0, 0);
    if (!scroller) return;
    scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24;
  });
  await page.waitForTimeout(400);
}

/** Show the address the hosted service gives a form, rather than this capture server's. */
async function hostedFormLink(page: Page) {
  await page.evaluate((origin) => {
    const link = document.querySelector<HTMLElement>("[data-testid=form-link]");
    if (link) link.textContent = (link.textContent ?? "").replace(origin, "https://app.openvpm.com");
    const embed = document.querySelector<HTMLTextAreaElement>("textarea[aria-label='Embed code']");
    if (embed) embed.value = embed.value.split(origin).join("https://app.openvpm.com");
  }, new URL(page.url()).origin);
}

export const shots: ShotDefinition[] = [
  {
    id: "dashboard",
    path: "/",
    targets: {
      "nav-dashboard": nav("Dashboard"),
      stats: { find: text("Today's Appointments"), closest: "div.grid" },
      followups: card("Follow-up work queue"),
      upcoming: card("Upcoming Appointments"),
      search: { find: css("header input, header button:has-text('Search')") },
      new: { find: (page) => page.locator("header").getByRole("button", { name: "New" }).first() },
    },
  },
  {
    id: "search",
    path: "/",
    prepare: async (page) => {
      await page.keyboard.press("ControlOrMeta+k");
      await page.waitForTimeout(300);
      await page.keyboard.type("Max", { delay: 60 });
      await page.waitForTimeout(1200);
    },
    targets: {
      palette: { find: css("[role=dialog]") },
    },
  },
  {
    id: "schedule",
    path: "/schedule",
    targets: {
      "nav-schedule": nav("Schedule"),
      "date-nav": { find: role("button", "Today"), closest: "div.flex" },
      views: { find: role("button", "Week"), closest: "div" },
      "doctor-filter": { find: (page) => page.locator("main").getByRole("combobox").first() },
      "new-appointment": { find: (page) => page.locator("main").getByRole("button", { name: "New Appointment" }).first() },
      "calendar-feed": { find: role("button", "Add to your calendar") },
      lane: { find: text(/^Dr\. Emily Walsh$/), closest: "div" },
    },
  },
  {
    id: "schedule-new",
    path: "/schedule",
    prepare: async (page) => {
      await page.locator("main").getByRole("button", { name: "New Appointment" }).first().click();
      await page.waitForTimeout(500);
    },
    targets: {
      dialog: { find: (page) => page.getByRole("heading", { name: "New Appointment" }), closest: "div[class*='rounded']" },
      patient: { find: (page) => page.getByPlaceholder("Search patients or owners..."), closest: "div:has(> label)" },
      type: { find: (page) => page.getByText("Appointment Type", { exact: true }), closest: "div" },
      doctor: { find: (page) => page.getByText("Doctor", { exact: true }), closest: "div" },
    },
  },
  {
    id: "schedule-confirm",
    path: "/schedule",
    prepare: (page) => openAppointmentWith(page, "Confirm"),
    targets: {
      popover: { find: css("[role=dialog]") },
      confirm: { find: (page) => page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true }) },
      edit: { find: (page) => page.getByRole("dialog").getByRole("button", { name: "Edit appointment" }) },
      cancel: { find: (page) => page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }) },
      "no-show": { find: (page) => page.getByRole("dialog").getByRole("button", { name: "No Show", exact: true }) },
    },
  },
  {
    id: "schedule-check-in",
    path: "/schedule",
    // Reminders can only go out for confirmed visits.
    prepare: (page) => openAppointmentWhere(page, /^\s*Confirmed/),
    targets: {
      popover: { find: css("[role=dialog]") },
      "check-in": { find: (page) => page.getByRole("dialog").getByRole("button", { name: "Check In", exact: true }) },
      reminder: { find: (page) => page.getByRole("dialog").getByRole("button", { name: /send reminder/i }) },
    },
  },
  {
    id: "schedule-in-exam",
    path: "/schedule",
    prepare: (page) => openAppointmentWith(page, "In Exam"),
    targets: {
      popover: { find: css("[role=dialog]") },
      "open-visit": { find: (page) => page.getByRole("dialog").getByRole("link", { name: "Open visit" }) },
      "view-chart": { find: (page) => page.getByRole("dialog").getByRole("link", { name: "View chart" }) },
      "in-exam": { find: (page) => page.getByRole("dialog").getByRole("button", { name: "In Exam", exact: true }) },
      "no-show": { find: (page) => page.getByRole("dialog").getByRole("button", { name: "No Show", exact: true }) },
    },
  },
  {
    id: "schedule-calendar-feed",
    path: "/schedule",
    prepare: async (page) => {
      await page.getByRole("button", { name: "Add to your calendar" }).click();
      const turnOn = page.getByRole("button", { name: "Turn on the calendar link" });
      if (await turnOn.isVisible({ timeout: 3_000 }).catch(() => false)) await turnOn.click();
      await page.getByRole("button", { name: "Copy link" }).waitFor();
      // Keep the private token out of the picture.
      await page.locator("[role=dialog] .font-mono").evaluate((el) => {
        el.textContent = (el.textContent ?? "").replace(/calendar\/[^/.]+\.ics$/, "calendar/••••••••••••.ics");
      });
    },
    targets: {
      popover: { find: css("[role=dialog]") },
      link: { find: css("[role=dialog] .font-mono") },
      copy: { find: (page) => page.getByRole("dialog").getByRole("button", { name: "Copy link" }) },
      "new-link": { find: (page) => page.getByRole("dialog").getByRole("button", { name: "Get a new link" }) },
    },
  },
  {
    id: "whiteboard",
    path: "/whiteboard",
    targets: {
      "nav-whiteboard": nav("Whiteboard"),
      live: { find: text(/^Live$/) },
      waiting: { find: column("Waiting") },
      "in-progress": { find: column("In Progress") },
      completed: { find: column("Completed") },
      "waiting-head": { find: (page) => column("Waiting")(page).locator("> div").first() },
      "in-progress-head": { find: (page) => column("In Progress")(page).locator("> div").first() },
      "completed-head": { find: (page) => column("Completed")(page).locator("> div").first() },
      "waiting-card": { find: (page) => column("Waiting")(page).locator("button").first() },
      "in-progress-card": { find: (page) => column("In Progress")(page).locator("button").first() },
      "completed-card": { find: (page) => column("Completed")(page).locator("button").first() },
    },
  },
  {
    id: "visit",
    path: "/schedule",
    prepare: openVisit,
    targets: {
      header: { find: role("button", /Start exam|Finish exam|Check out/), closest: "div[class*='rounded']" },
      "start-exam": { find: role("button", /Start exam/) },
      checklist: { find: text("FINISH THIS VISIT"), closest: "div[class*='rounded']" },
    },
  },
  {
    id: "visit-work",
    path: "/schedule",
    // Clinical work buttons only appear once the exam has started.
    prepare: openExamVisit,
    scrollTo: "clinical-work",
    targets: {
      "clinical-work": card("Clinical work"),
      actions: { find: clinicalLink("Prescribe"), closest: "div.flex-wrap" },
      soap: { find: clinicalLink(/^(Write SOAP note|Resume SOAP draft)$/) },
      prescribe: { find: clinicalLink("Prescribe") },
      vaccination: { find: clinicalLink("Vaccination") },
      "lab-result": { find: clinicalLink("Lab result") },
      procedure: { find: clinicalLink("Procedure") },
      vitals: card("Visit vitals"),
    },
  },
  {
    id: "visit-exam",
    path: "/schedule",
    prepare: openExamVisit,
    scrollTo: "charge-capture",
    targets: {
      "charge-capture": card("Charge capture"),
      "clinical-work": card("Clinical work"),
    },
  },
  {
    id: "patients",
    path: "/patients",
    targets: {
      "nav-patients": nav("Patients"),
      search: { find: (page) => page.getByPlaceholder(/Search patients/) },
      species: { find: (page) => page.locator("main").getByRole("combobox").first() },
      "new-patient": { find: role("button", "New Patient") },
      duplicates: { find: role("button", "Review duplicates") },
      list: { find: css("main table") },
    },
  },
  {
    id: "patient",
    path: "/patients",
    prepare: (page) => openPatient(page, "Max"),
    targets: {
      header: { find: role("button", "Download Summary"), closest: "div[class*='rounded']" },
      allergies: { find: text(/^Allergies$/), closest: "div[class*='rounded']" },
      actions: { find: role("button", "Capture photos"), closest: "div.flex" },
      tabs: { find: css("[role=tablist]") },
      owner: { find: role("button", "James Patterson") },
    },
  },
  ...(["Vitals", "Vaccinations"] as const).map(
    (tab): ShotDefinition => ({
      // A pet without allergies, so the name, tabs, and form fit on one screen.
      id: `patient-${tab.toLowerCase()}`,
      path: "/patients",
      prepare: async (page) => {
        await openPatient(page, "Penny");
        await page.getByRole("tab", { name: tab }).click();
        await page.waitForTimeout(700);
      },
      targets: {
        pet: { find: (page) => page.getByRole("heading", { name: "Penny" }), closest: "div[class*='rounded']" },
        tab: { find: (page) => page.getByRole("tab", { name: tab }) },
        panel: { find: css("[role=tabpanel]") },
        ...(tab === "Vitals"
          ? { record: { find: role("button", "Record vitals") } }
          : { certificate: { find: role("button", "Download vaccination certificate") }, history: { find: css("[role=tabpanel] table") } }),
      },
    }),
  ),
  ...(["Medical Records", "Weight History", "Documents"] as const).map(
    (tab): ShotDefinition => ({
      id: `patient-${tab.toLowerCase().replace(/\s+/g, "-")}`,
      path: "/patients",
      prepare: async (page) => {
        await openPatient(page, "Max");
        await page.getByRole("tab", { name: tab }).click();
        await page.waitForTimeout(700);
        await page.getByRole("tab", { name: tab }).scrollIntoViewIfNeeded();
        await page.mouse.wheel(0, 260);
        await page.waitForTimeout(400);
      },
      targets: {
        tab: { find: (page) => page.getByRole("tab", { name: tab }) },
        panel: { find: css("[role=tabpanel]") },
      },
    }),
  ),
  {
    id: "patient-documents-upload",
    path: "/patients",
    prepare: async (page) => {
      await openPatient(page, "Max");
      await page.getByRole("tab", { name: "Documents" }).click();
      await page.waitForTimeout(700);
      await page.getByLabel("Document category").selectOption("lab-results");
      await uploadInput(page).setInputFiles({
        name: "outside-lab-cbc-chemistry.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("%PDF-1.4\n%%EOF\n"),
      });
      await page.getByRole("heading", { name: "Add a patient document" }).scrollIntoViewIfNeeded();
      await page.mouse.wheel(0, 200);
      await page.waitForTimeout(400);
    },
    targets: {
      form: { find: (page) => page.getByRole("heading", { name: "Add a patient document" }), closest: "div[class*='rounded']" },
      category: { find: (page) => page.getByLabel("Document category"), closest: "label" },
      file: { find: uploadInput, closest: "label" },
      upload: { find: role("button", "Upload document") },
      "lab-note": { find: text(/^The original report is saved in Documents/) },
      tab: { find: (page) => page.getByRole("tab", { name: "Documents" }) },
    },
  },
  {
    id: "clients",
    path: "/clients",
    targets: {
      "nav-clients": nav("Clients"),
      search: { find: (page) => page.getByPlaceholder(/Search clients/) },
      "new-client": { find: role("button", "New Client") },
      list: { find: css("main table") },
    },
  },
  {
    id: "client-new",
    path: "/clients/new",
    prepare: async (page) => {
      await page.locator("#firstName").fill("Alex");
      await page.locator("#lastName").fill("Morgan");
      await page.locator("#email").fill("alex.morgan@example.com");
      await page.locator("#phone").fill("(555) 010-2001");
      await page.locator("#phone").blur();
    },
    targets: {
      form: { find: (page) => page.getByRole("heading", { name: "New Client" }), closest: "div:has(> form)" },
      names: { find: css("#firstName"), closest: "div.grid" },
      contact: { find: css("#preferredContactMethod"), closest: "div[class*='rounded']" },
      consent: { find: text("I confirm the client explicitly consented to SMS"), closest: "label" },
      create: { find: role("button", "Create Client") },
    },
  },
  {
    id: "patient-new",
    path: "/patients/new",
    prepare: async (page) => {
      await page.getByPlaceholder("Search clients by name or email...").fill("Patterson");
      await page.getByRole("button", { name: /James Patterson/ }).first().click();
      await page.locator("#name").fill("Biscuit");
      await page.locator("#name").blur();
      await page.waitForTimeout(300);
    },
    targets: {
      form: { find: (page) => page.getByRole("heading", { name: "New Patient" }), closest: "div:has(> form)" },
      owner: { find: text("Owner (Client) *"), closest: "div" },
      name: { find: css("#name"), closest: "div:has(> label)" },
      species: { find: css("#species"), closest: "div:has(> label)" },
      create: { find: role("button", "Create Patient") },
    },
  },
  {
    id: "client",
    path: "/clients",
    prepare: async (page) => {
      await page.locator("tbody tr").first().click();
      await settle(page);
    },
    targets: {
      portal: card("Client Portal"),
      "create-link": { find: role("button", "Create Link") },
      log: card("Communication Log"),
      pets: card(/^Patients \(/),
    },
  },
  {
    id: "records",
    path: "/records",
    targets: {
      "nav-records": nav("Records"),
      search: { find: (page) => page.getByPlaceholder(/Search for a patient|Search patients/) },
    },
  },
  {
    id: "lab-inbox",
    path: "/lab-results",
    targets: {
      "nav-lab": nav("Lab Inbox"),
      filters: { find: role("button", "Action required"), closest: "div.flex" },
      result: { find: role("button", "Mark reviewed"), closest: "div[class*='rounded-xl'], div[class*='rounded-lg']" },
      "mark-reviewed": { find: role("button", "Mark reviewed") },
      "assign-follow-up": { find: role("button", "Assign follow-up") },
    },
  },
  {
    id: "billing",
    path: "/billing",
    targets: {
      "nav-billing": nav("Billing"),
      dispenses: card("Unbilled medication dispenses"),
      stats: { find: text(/^Outstanding$/), closest: "div.grid" },
      tabs: { find: role("button", "Draft"), closest: "div" },
      list: { find: css("main table") },
      "new-invoice": { find: (page) => page.locator("main").getByRole("link", { name: "New Invoice" }) },
      "mark-sent": { find: css("main button[title='Mark as Sent']") },
    },
  },
  {
    id: "invoice-sent",
    path: "/billing",
    prepare: (page) => expandInvoice(page, "Sent"),
    scrollTo: "payments",
    targets: {
      payments: { find: role("button", "Record Payment"), closest: "div[class*='rounded'], section" },
      "record-payment": { find: role("button", "Record Payment") },
      "take-card": { find: role("button", "Take Card") },
      adjust: { find: role("button", "Credit / Write Off") },
      email: { find: role("button", "Email Invoice") },
    },
  },
  {
    id: "invoice-draft",
    path: "/billing",
    prepare: (page) => expandInvoice(page, "Draft"),
    targets: {
      row: { find: (page) => page.locator("tbody tr").filter({ hasText: "Draft" }).first() },
    },
  },
  {
    id: "inventory",
    path: "/inventory",
    targets: {
      "nav-inventory": nav("Inventory"),
      tabs: { find: (page) => page.locator("main").getByText("Suppliers", { exact: true }).first(), closest: "div" },
      stats: { find: text(/^Needs attention$/), closest: "div.grid" },
      search: { find: (page) => page.getByPlaceholder(/Search by name or SKU/) },
      "add-product": { find: role("button", "Add Product") },
      list: { find: css("main table") },
    },
  },
  {
    id: "inbox",
    path: "/inbox",
    prepare: async (page) => {
      await page.getByText("Richard Nguyen").first().click();
      await page.waitForTimeout(800);
    },
    targets: {
      "nav-inbox": { find: (page) => page.locator("aside, nav").getByRole("link", { name: /^Inbox/ }).first() },
      filters: { find: role("button", "Unread"), closest: "div" },
      list: { find: text("Richard Nguyen"), closest: "ul, div[class*='overflow']" },
      "new-message": { find: role("button", "New Message") },
    },
  },
  {
    id: "recalls",
    path: "/recalls",
    prepare: async (page) => {
      // Tick the one recall that's ready, so Send selected is live.
      // "Ready" is case-sensitive, so "Already reminded" rows don't match.
      const box = page.locator("main tbody tr").filter({ hasText: /Ready/ }).getByRole("checkbox").first();
      await box.waitFor({ timeout: 10_000 });
      await box.check();
      await page.waitForTimeout(300);
    },
    targets: {
      "nav-recalls": nav("Recalls"),
      stats: { find: text(/^Overdue patients$/), closest: "div.grid" },
      preview: card("Recipient preview"),
      list: { find: css("main table") },
      vaccines: { find: (page) => page.locator("main tbody tr").first().locator("td").nth(2) },
      eligibility: { find: (page) => page.locator("main tbody td").filter({ hasText: /^(Ready|Blocked|Already reminded)/ }).first() },
      "send-selected": { find: role("button", /^Send selected/) },
      "ready-row": { find: (page) => page.locator("main tbody tr").filter({ hasText: /Ready/ }).first() },
    },
  },
  {
    id: "care-reminders",
    path: "/care-reminders",
    targets: {
      "nav-reminders": nav("Care Reminders"),
      stats: { find: text(/^Due or overdue$/), closest: "div.grid" },
      queue: card("Patient follow-up queue"),
      add: { find: role("button", "Add reminder") },
      filters: { find: (page) => page.locator("main").getByRole("button", { name: "Completed", exact: true }), closest: "div.flex" },
      row: { find: (page) => page.locator("main tbody tr").first() },
      complete: { find: role("button", "Complete") },
      contact: { find: role("button", "Contact client") },
    },
  },
  {
    id: "forms",
    path: "/forms",
    prepare: async (page) => {
      await ensureSubmission(page);
      await page.goto("/forms");
      await settle(page);
    },
    targets: {
      "nav-forms": { find: (page) => page.locator("aside, nav").getByRole("link", { name: /^Forms/ }).first() },
      tabs: { find: css("main [role=tablist]") },
      "new-form": { find: (page) => page.locator("main").getByRole("button", { name: "New form", exact: true }) },
      "paper-form": { find: (page) => page.locator("main").getByRole("button", { name: "Add a paper form", exact: true }) },
      actions: { find: (page) => page.locator("main").getByRole("button", { name: "Add a paper form", exact: true }), closest: "div.flex-wrap" },
      filters: { find: css("main [aria-label='Filter submissions']") },
      inbox: { find: css("main section[aria-label='Submissions'] ul") },
    },
  },
  {
    id: "forms-new",
    path: "/forms",
    prepare: async (page) => {
      await page.locator("main").getByRole("button", { name: "New form", exact: true }).click();
      await page.getByRole("heading", { name: "Start from a ready-made form" }).waitFor();
      await settle(page);
    },
    targets: {
      templates: { find: css("main section[aria-labelledby='new-form-heading']") },
      "new-client": { find: (page) => page.getByRole("button", { name: new RegExp(`^${FORM_NAME}`) }) },
    },
  },
  {
    id: "form-share",
    path: "/forms",
    prepare: async (page) => {
      await openLiveForm(page);
      await hostedFormLink(page);
    },
    targets: {
      title: { find: css("main h1") },
      actions: { find: (page) => page.getByRole("button", { name: "Pause", exact: true }), closest: "div.flex-wrap" },
      pause: { find: (page) => page.getByRole("button", { name: "Pause", exact: true }) },
      print: { find: (page) => page.locator("main").getByRole("link", { name: "Print" }) },
      share: { find: css("main section[aria-labelledby='share-heading']") },
      qr: { find: (page) => page.getByLabel("QR code for the form"), closest: "div" },
      link: { find: (page) => page.getByTestId("form-link") },
      embed: { find: (page) => page.getByLabel("Embed code") },
    },
  },
  {
    id: "form-builder",
    path: "/forms",
    prepare: async (page) => {
      await openLiveForm(page);
      // Open one question so its settings show.
      await page.getByRole("button", { name: /^\d+\s*Approximate weight/ }).first().click();
      await page.waitForTimeout(300);
      await scrollContentTo(page, "main section[aria-label='Section Your pets']");
    },
    targets: {
      sections: { find: css("main section[aria-label='Section Your pets']") },
      question: { find: css("[data-field-editor='weight']") },
      preview: { find: css("main aside[aria-label='Preview']") },
    },
  },
  {
    id: "form-look",
    path: "/forms",
    prepare: async (page) => {
      await openLiveForm(page);
      await scrollContentTo(page, "main section[aria-labelledby='builder-look-heading']");
    },
    targets: {
      look: { find: css("main section[aria-labelledby='builder-look-heading']") },
    },
  },
  {
    id: "form-submission",
    path: "/forms",
    prepare: openSubmission,
    targets: {
      answers: { find: (page) => page.getByRole("heading", { name: "About you" }), closest: "section" },
      file: { find: css("form[aria-labelledby='file-heading']") },
      client: { find: (page) => page.getByText("Client", { exact: true }), closest: "fieldset" },
      pets: { find: (page) => page.getByText("Pets", { exact: true }), closest: "fieldset" },
      "file-button": { find: (page) => page.getByRole("button", { name: "File", exact: true }) },
      dismiss: { find: (page) => page.getByRole("button", { name: "Dismiss without filing" }) },
    },
  },
  {
    id: "forms-paper",
    path: "/forms",
    prepare: async (page) => {
      await openLiveForm(page);
      await page.goto("/forms");
      await settle(page);
      await page.locator("main").getByRole("button", { name: "Add a paper form", exact: true }).click();
      await page.getByRole("heading", { name: "Add a paper form" }).waitFor();
      await settle(page);
    },
    targets: {
      panel: { find: css("main form[aria-labelledby='paper-form-heading']") },
      which: { find: css("#paper-form"), closest: "div" },
      photo: { find: (page) => page.getByLabel("Photo or scan of the paper form"), closest: "div" },
      read: { find: (page) => page.locator("main form[aria-labelledby='paper-form-heading'] button[type=submit]") },
    },
  },
  {
    id: "form-paper-check",
    path: "/forms",
    prepare: async (page) => {
      await openLiveForm(page);
      const scan = await paperScan(page);
      await page.goto("/forms");
      await settle(page);
      await page.locator("main").getByRole("button", { name: "Add a paper form", exact: true }).click();
      await page.locator("#paper-form").selectOption({ label: FORM_NAME });
      await page.getByLabel("Photo or scan of the paper form").setInputFiles({ name: "new-client-form.jpg", mimeType: "image/jpeg", buffer: scan });
      await page.locator("main form[aria-labelledby='paper-form-heading'] button[type=submit]").click();
      await page.getByRole("heading", { name: "Check a paper form" }).waitFor();
      await page.getByRole("button", { name: "Save to inbox" }).waitFor({ timeout: 60_000 });
      // Type in what's on the page, as staff do without AI.
      await page.getByLabel("First name").fill("Sam");
      await page.getByLabel("Last name").fill("Okafor");
      await page.getByLabel("Mobile phone").fill("(555) 010-3381");
      await page.getByLabel("Email").fill("sam.okafor@example.com");
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await settle(page);
    },
    targets: {
      scan: { find: css("main section[aria-label='Scan']") },
      answers: { find: css("main section[aria-label='Answers']") },
    },
  },
  {
    id: "controlled-substances",
    path: "/controlled-substances",
    targets: {
      "nav-controlled": nav("Controlled Substances"),
      "log-entry": { find: role("button", "Log Entry") },
      balances: { find: text("Drug Balance Summary"), closest: "button, div[class*='rounded']" },
      log: { find: css("main table") },
    },
  },
  {
    id: "reports",
    path: "/reports",
    targets: {
      "nav-reports": nav("Reports"),
      range: { find: role("button", "Last 30 Days"), closest: "div[class*='rounded'], div.flex" },
      tabs: { find: role("button", "Appointments"), closest: "div" },
      export: { find: role("button", "Export CSV"), closest: "div.flex" },
    },
  },
  {
    id: "agent",
    path: "/agent",
    targets: {
      "nav-agent": nav("Agent"),
      prompts: { find: text("What can I help you with?"), closest: "div" },
      composer: { find: css("main textarea") },
    },
  },
  {
    id: "imported-history",
    path: "/migration-archive",
    targets: {
      "nav-imported": nav("Imported History"),
    },
  },
  {
    id: "settings",
    path: "/settings",
    targets: {
      "nav-settings": nav("Settings"),
      sections: { find: (page) => page.locator("main").getByRole("button", { name: "Practice Info" }), closest: "nav, aside, div[class*='rounded']" },
      practice: card("Practice details"),
    },
  },
  ...(
    [
      ["settings-staff", "Staff"],
      ["settings-services", "Services & Pricing"],
      ["settings-appointment-types", "Appointment Types"],
      ["settings-data", "Data"],
      ["settings-plan", "Plan & Billing"],
    ] as const
  ).map(
    ([id, section]): ShotDefinition => ({
      id,
      path: "/settings",
      prepare: (page) => openSettings(page, section),
      targets: {
        section: { find: (page) => page.locator("main").getByRole("button", { name: section, exact: true }) },
      },
    }),
  ),
  {
    id: "settings-booking-intake",
    path: "/settings",
    prepare: async (page) => {
      await openSettings(page, "Online Booking");
      await scrollContentTo(page, "section[aria-labelledby='booking-intake-settings-heading']");
    },
    targets: {
      intake: { find: css("section[aria-labelledby='booking-intake-settings-heading']") },
      source: { find: css("section[aria-labelledby='booking-intake-settings-heading'] fieldset") },
    },
  },
];
