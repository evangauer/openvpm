# Visit forms

Visit forms are questions a clinic asks pet owners before a visit. Owners answer
online without an account, or on a printed copy the clinic reads back in. What
they send waits in **Forms → Inbox** until someone at the clinic files it to a
client.

```
build a form ──► publish ──► /f/<link>  (link, QR code, or embedded on the clinic's site)
                                 │  answers and attached files
                                 ▼
print a copy ──► owner fills it in ──► photo ──► AI reads it ──► staff check it
                                 │
                                 ▼
                     Forms → Inbox  ──►  "File" to a client
                                 │
                                 ▼
   client · patients · weight · documents on the pet's chart · the answers on the client
```

## Building a form

**Forms → New form** (administrators). Start from a ready-made form (new client
and pet, prescription refill, boarding and grooming, surgery and anesthesia,
previsit history) and change it:

- Reword, reorder, add and remove questions and sections. A question can be a
  short answer, paragraph, yes or no, one choice, several choices, date, number,
  weight, phone, email, address, or a photo or PDF upload, and can be asked only
  after an earlier yes/no or choice answer.
- The contact section and the pet section fill in the client and patient
  records when a submission is filed, so their name, species, phone and email
  questions keep their answer types. Owners can describe more than one pet.
- **Look and finish**: the clinic logo from Settings, a logo for this form, or
  none; the clinic name, color, phone and email shown; the note above the Send
  button and the thank-you message.

The preview beside the builder is the owner's page itself. Publishing gives the
form a link that never changes, a QR code, and HTML to embed it in the clinic's
website. Only `/f/*` pages may be framed by other sites; every other page keeps
`frame-ancestors 'none'`. Pausing a form keeps its link but says it is closed.

A **booking form** is asked on the public booking page instead of being shared
by link. Choose it in **Settings → Online Booking → Pre-visit intake**. Its
answers are saved with the appointment request and written into the
appointment note.

## What owners send

Answers are checked in the browser and again on the server with the same rules.
Sends are rate limited per visitor and per form, and a hidden field and a
minimum fill time keep scripts out. A retried send is saved once.

Files (PDF, JPG, PNG or WebP, up to 4 MB each, 10 per submission) upload as
they are attached and wait in private storage under `<practice>/form-uploads/`.
Nobody sees one until its submission arrives. Files attached to a form that was
never sent are deleted after two days by the daily `rate-limit-cleanup` job.

## Email alerts

When an owner sends a form online, the clinic gets an email,
`New form: <form name>`, saying when it arrived, with a button that opens the
submission in OpenVPM. Answers, owner and pet details are never in the email;
they stay in OpenVPM.

- It goes to the practice email in **Settings → Practice Info**. Without one,
  nothing is sent.
- Only online sends alert. Booking requests already reach the communications
  inbox, and paper forms are added by staff.
- One email per submission, sent after the submission is saved. A retried send
  doesn't email again, and an email that fails never affects the owner's send.
- At most 10 alert emails per clinic per hour. Past that, emails pause until
  the hour is up, and the last one before the pause says so. The inbox still
  has every submission.
- Administrators turn alerts off or on with **Email the clinic when a form
  arrives** under **Forms → Your forms**. They are on by default.
- Alerts use the same email setup as the rest of OpenVPM (`RESEND_API_KEY`).
  A self-hosted install without email writes them to the server log instead.

## Paper forms

**Print** on a form opens a paper copy with lines and boxes for each question.
When a filled-in copy comes back, **Forms → Add a paper form** takes a photo or
scan. If AI is configured (see `AI_MODEL` in `.env.example`), it reads the page
into the form's questions; each answer is matched to its question's type and
anything that doesn't fit is left blank rather than guessed. Staff check every
answer beside the scan and save it to the inbox. Without AI, staff type the
answers in beside the scan. Reading a page counts as one AI action on the hosted
service.

## Filing

Filing a submission suggests the client it matches by email or phone, or makes
a new client from the contact answers. Each pet is matched to an existing
patient, added as a new one, or skipped, and a reported weight is recorded.
Attached files and the paper scan become documents on the pet's chart, uploaded
by the staff member who filed. Filed forms are listed on the client's page.

Answers are owner-reported. They do not overwrite an existing client's or
patient's saved details.

## Backups

The practice database backup (**Settings → Data → Export Database Backup**, and
the nightly backup on OpenVPM Cloud) includes the clinic's forms, every
submission with the owner's original answers whether it is filed, waiting or
dismissed, and a manifest of each attachment on a submission: its storage key,
size and SHA-256. Like other attachments, the file bytes are not in the JSON.
Once a submission is filed its attachments are also patient documents and are
covered by attachment recovery. Until then they are only in primary storage.
Files attached to a form that was never sent are left out. A removed form is
kept in the backup when submissions were made from it.

Restoring a backup brings forms back as they were, including their published
links, then submissions, then attachments. A backup with form attachments
restores only into its original practice. See
[Backup and Restore Runbook](backup-restore-runbook.md).
