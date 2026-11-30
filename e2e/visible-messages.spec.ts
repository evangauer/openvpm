import { test, expect, type Page } from "@playwright/test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import postgres from "postgres";
test.skip(process.env.VISIBLE_MESSAGES_UI_E2E !== "1", "Requires explicit disposable local synthetic database/server");

test("owner and staff read only visible history, recover stationary failures and protect household drafts", async ({ page }, testInfo) => {
  const url = process.env.VISIBLE_MESSAGES_UI_DATABASE_URL;
  if (!url || !["localhost","127.0.0.1"].includes(new URL(url).hostname) || !/^\/openvpm_workflow_e2e_[a-z0-9]+$/.test(new URL(url).pathname)) throw Error("Disposable loopback workflow database required");
  const db = postgres(url,{max:1});
  try {
    const practice=randomUUID(), user=randomUUID(), client=randomUUID(), other=randomUUID(), maple=randomUUID(), juniper=randomUUID();
    const email=`inbox-${user}@example.invalid`, token=randomBytes(32).toString("hex"), hash=createHash("sha256").update(token).digest("hex");
    await db`delete from rate_limit_buckets where key like 'portal-session:%'`;
    await db`insert into practices(id,name,timezone) values(${practice},'Fictional Inbox Clinic','UTC')`;
    await db`insert into users(id,practice_id,name,email,password_hash,role,email_verified_at) select ${user},${practice},'Fictional Inbox Staff',${email},password_hash,'admin',now() from users where email='admin@neighborhoodvet.example.com' and deleted_at is null`;
    await db`insert into clients(id,practice_id,first_name,last_name,access_token,portal_access_token_expires_at) values(${client},${practice},'Casey','Inbox Fictional',${hash},now()+interval '30 minutes'),(${other},${practice},'Other','Inbox Household',null,null)`;
    await db`insert into patients(id,practice_id,client_id,name,species) values(${maple},${practice},${client},'Maple Inbox','canine'),(${juniper},${practice},${client},'Juniper Inbox','feline')`;
    const outbound:string[]=[], inbound:string[]=[];
    for(let i=0;i<30;i++) {
      const out=randomUUID(), into=randomUUID(); outbound.push(out); inbound.push(into);
      const when=new Date(Date.now()-(60-i)*60000);
      await db`insert into communications(id,practice_id,client_id,channel,direction,content,status,read_at,created_at) values
        (${out},${practice},${client},'portal','outbound',${i===10?"Long fictional clinic message\n"+"L\n".repeat(1200):`Clinic ${i}: Maple and Juniper fictional care message. `.repeat(3)},${i<10?'read':'sent'},${i<10?when:null},${when}),
        (${into},${practice},${client},'portal','inbound',${i===0?"Long fictional owner message\n"+"L\n".repeat(1200):`Owner ${i}: fictional pet history. `.repeat(3)},'pending',null,${new Date(when.getTime()+1000)})`;
    }
    await db`insert into communications(practice_id,client_id,channel,direction,content,status) values(${practice},${other},'portal','inbound','Other household message','pending')`;
    await page.addInitScript(()=>{localStorage.setItem("openvpm.cookie-consent.v1","essential");sessionStorage.setItem("ovpm_verify_email_dismissed","1");});
    await page.goto("/login");await page.getByLabel("Email").fill(email);await page.getByLabel("Password").fill("password123");
    await page.getByRole("button",{name:"Sign in",exact:true}).click();await page.waitForURL(url=>url.pathname==="/");
    await page.getByRole("button",{name:"I'll finish later",exact:true}).click();await expect(page.getByRole("dialog")).not.toBeVisible();
    await page.goto(`/portal/access/${token}`);await page.getByRole("button",{name:"Continue securely"}).click();await page.waitForURL("/portal");
    await expect(page.getByText("Maple Inbox",{exact:true})).toBeVisible();await expect(page.getByText("Juniper Inbox",{exact:true})).toBeVisible();
    let attempts=0;
    const readPattern="**/api/trpc/portal.markMessagesRead*";
    await page.route(readPattern,async route=>{ attempts++; if(attempts===1) await route.abort("failed");else await route.continue(); });
    await page.goto("/portal/messages");
    const history=page.getByLabel("Conversation messages");
    await expect.poll(()=>attempts).toBeGreaterThanOrEqual(1);
    const initialScroll=await history.evaluate(el=>el.scrollTop);
    await expect.poll(()=>attempts,{timeout:10000}).toBeGreaterThanOrEqual(2);
    await expect.poll(async()=>Number((await db`select count(*)::int n from communications where id=${outbound[10]} and read_at is not null`)[0]!.n)).toBe(1);
    expect(await history.evaluate(el=>el.scrollTop)).toBeCloseTo(initialScroll,0);
    await expect(page.locator(`[data-message-id="${outbound[10]}"]`)).toBeInViewport();
    expect((await db`select read_at from communications where id=${outbound[29]}`)[0]!.read_at).toBeNull();
    await page.getByRole("button",{name:"Latest messages",exact:true}).click();
    await expect.poll(async()=>Boolean((await db`select read_at from communications where id=${outbound[29]}`)[0]!.read_at)).toBe(true);
    await page.unroute(readPattern);
    const message=page.getByLabel("Message",{exact:true});await message.fill("Maple owner reply; Juniper is a separate fictional pet.");
    page.once("dialog",dialog=>dialog.dismiss());await page.getByRole("link",{name:"Back to portal",exact:true}).click();
    await expect(message).toHaveValue("Maple owner reply; Juniper is a separate fictional pet.");expect(new URL(page.url()).pathname).toBe("/portal/messages");
    async function holdSend(pattern:string, action:()=>Promise<void>, blocked:()=>Promise<void>) {
      let release!:()=>void, persisted!:()=>void, finished!:()=>void;const gate=new Promise<void>(r=>release=r), saved=new Promise<void>(r=>persisted=r), done=new Promise<void>(r=>finished=r);
      await page.route(pattern,async route=>{const response=await route.fetch();persisted();await gate;await route.fulfill({response});finished();});
      await action();await saved;try{await blocked();}finally{release();}await done;await page.unroute(pattern);
    }
    await holdSend("**/api/trpc/portal.createMessage*",()=>page.getByRole("button",{name:"Send",exact:true}).click(),()=>expect(message).toBeDisabled());
    await expect(message).toHaveValue("");await page.waitForFunction(()=>!window.history.state?.__openvpmUnsavedGuard);await page.reload();await page.getByRole("button",{name:"Latest messages",exact:true}).click();await expect(page.getByText("Maple owner reply; Juniper is a separate fictional pet.",{exact:true})).toBeInViewport();
    const [ownerReply]=await db`select id from communications where client_id=${client} and content='Maple owner reply; Juniper is a separate fictional pet.'`;
    await page.goto("/inbox");await page.getByRole("button",{name:/Casey Inbox Fictional/}).click();
    const staffHistory=page.getByLabel("Conversation messages");
    await expect.poll(async()=>Boolean((await db`select read_at from communications where id=${inbound[0]}`)[0]!.read_at)).toBe(true);
    expect((await db`select read_at from communications where id=${ownerReply.id}`)[0]!.read_at).toBeNull();
    if(testInfo.project.name==="mobile390") {
      await expect(page.getByRole("button",{name:/Show details/})).toBeVisible();
      expect((await staffHistory.boundingBox())!.height).toBeGreaterThan(180);
      const composer=await page.getByLabel("Reply message").boundingBox();expect(composer!.y+composer!.height).toBeLessThanOrEqual(844);
    }
    // A transient settings failure removes rows; recovery must observe the new
    // elements even when the conversation response and unread IDs are unchanged.
    let failSettings=true;
    const settingsPattern="**/api/trpc/*communications.settings*";
    await page.route(settingsPattern,async route=>{
      const response=await route.fetch();
      if(!failSettings){await route.fulfill({response});return;}
      const payload=await response.json(), paths=new URL(route.request().url()).pathname.split("/api/trpc/")[1]!.split(",");
      const index=paths.indexOf("communications.settings");
      payload[index]={error:{json:{message:"Synthetic settings outage",code:-32603,data:{code:"INTERNAL_SERVER_ERROR",httpStatus:500,path:"communications.settings"}}}};
      await route.fulfill({response,body:JSON.stringify(payload)});
    });
    await page.clock.setFixedTime(new Date(Date.now()+360000));
    await page.evaluate(()=>{window.dispatchEvent(new Event("offline"));window.dispatchEvent(new Event("online"));});
    await expect(staffHistory.getByText("Synthetic settings outage",{exact:true})).toBeVisible();
    expect((await db`select read_at from communications where id=${ownerReply.id}`)[0]!.read_at).toBeNull();
    failSettings=false;
    await page.evaluate(()=>{window.dispatchEvent(new Event("offline"));window.dispatchEvent(new Event("online"));});
    await expect(staffHistory.locator("[data-message-id]")).toHaveCount(61);
    await page.unroute(settingsPattern);await page.clock.setFixedTime(new Date());
    await page.getByRole("button",{name:"Latest messages",exact:true}).click();
    await expect.poll(async()=>Boolean((await db`select read_at from communications where id=${ownerReply.id}`)[0]!.read_at)).toBe(true);
    const draft=page.getByLabel("Reply message");await draft.fill("Private draft for Casey only");
    if(testInfo.project.name==="mobile390") {
      page.once("dialog",dialog=>dialog.dismiss());await page.getByRole("button",{name:"Back to conversations",exact:true}).click();await expect(draft).toHaveValue("Private draft for Casey only");
      page.once("dialog",dialog=>dialog.accept());await page.getByRole("button",{name:"Back to conversations",exact:true}).click();
    } else {
      page.once("dialog",dialog=>dialog.dismiss());await page.getByRole("button",{name:/Other Inbox Household/}).click();await expect(draft).toHaveValue("Private draft for Casey only");
      page.once("dialog",dialog=>dialog.accept());
    }
    await page.getByRole("button",{name:/Other Inbox Household/}).click();await expect(draft).toHaveValue("");
    if(testInfo.project.name==="mobile390") await page.getByRole("button",{name:"Back to conversations",exact:true}).click();
    await page.getByRole("button",{name:/Casey Inbox Fictional/}).click();
    await draft.fill("Staff reviewed Maple's reply; Juniper records remain separate.");
    await holdSend("**/api/trpc/communications.create*",()=>page.getByRole("button",{name:"Send",exact:true}).click(),async()=>{await expect(draft).toBeDisabled();await expect(page.getByLabel("Reply channel")).toBeDisabled();});
    await expect(draft).toHaveValue("");
    const [staffReply]=await db`select client_id,channel from communications where practice_id=${practice} and content='Staff reviewed Maple''s reply; Juniper records remain separate.'`;
    expect(staffReply).toMatchObject({client_id:client,channel:"portal"});
    await page.reload();await page.getByRole("button",{name:/Casey Inbox Fictional/}).click();await page.getByRole("button",{name:"Latest messages",exact:true}).click();
    await expect(page.getByText("Staff reviewed Maple's reply; Juniper records remain separate.",{exact:true})).toBeInViewport();
    const unmatched=randomUUID();
    await db`insert into communications(id,practice_id,channel,direction,content,status) values(${unmatched},${practice},'sms','inbound','Synthetic unmatched inbound fixture','pending')`;
    await page.reload();await page.getByRole("button",{name:/Unmatched SMS/}).click();
    await page.getByPlaceholder("Search clients...").fill("Casey Inbox");
    await holdSend("**/api/trpc/communications.linkCommunicationToClient*",()=>page.getByRole("button",{name:/Casey Inbox Fictional.*No contact info/}).click(),async()=>{
      if(testInfo.project.name==="mobile390") await page.getByRole("button",{name:"Back to conversations",exact:true}).click();
      await page.getByRole("button",{name:/Other Inbox Household/}).click();await draft.fill("Private later household draft");
    });
    await expect(page.getByRole("heading",{name:"Other Inbox Household",exact:true})).toBeVisible();await expect(draft).toHaveValue("Private later household draft");
    expect((await db`select client_id from communications where id=${unmatched}`)[0]!.client_id).toBe(client);
    page.once("dialog",dialog=>dialog.accept());await page.goto("/portal/messages");await page.getByRole("button",{name:"Latest messages",exact:true}).click();await expect(page.getByText("Staff reviewed Maple's reply; Juniper records remain separate.",{exact:true})).toBeInViewport();
    await message.fill("Unsent sign-out draft");page.once("dialog",dialog=>dialog.dismiss());await page.getByRole("button",{name:"Sign out",exact:true}).click();
    expect(Number((await db`select count(*)::int n from portal_sessions where client_id=${client} and revoked_at is null`)[0]!.n)).toBe(1);await expect(message).toHaveValue("Unsent sign-out draft");
    page.once("dialog",dialog=>dialog.accept());await page.getByRole("button",{name:"Sign out",exact:true}).click();await page.waitForURL(url=>!url.pathname.startsWith("/portal"));
    expect(Number((await db`select count(*)::int n from portal_sessions where client_id=${client} and revoked_at is null`)[0]!.n)).toBe(0);
    await page.goto("/portal/messages");await expect(page.getByText("Unable to load messages",{exact:true})).toBeVisible();await expect(page.getByText("Unsent sign-out draft",{exact:true})).toHaveCount(0);
  } finally {await db.end();}
});
