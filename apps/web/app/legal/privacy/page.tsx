export const metadata = {
  title: "Privacy Policy - OpenVPM",
};

export default function PrivacyPage() {
  return (
    <>
      <h1>Privacy Policy</h1>
      <p>Last updated: November 29, 2026</p>

      <p>
        This policy explains what OpenVPM Cloud and the OpenVPM websites
        collect, why, and the choices you have. In short: your practice&apos;s
        data belongs to your practice. We use it to run the service, not to
        sell or advertise.
      </p>

      <h2>What we collect</h2>
      <ul>
        <li>
          <strong>Account data:</strong> names, emails, and roles for your
          staff accounts, plus your practice&apos;s name, country, and
          settings.
        </li>
        <li>
          <strong>Practice records:</strong> the clients, patients,
          appointments, medical records, messages, and invoices your team
          enters. We process this data on your behalf; your practice controls
          it.
        </li>
        <li>
          <strong>Billing data:</strong> subscription status and usage counts.
          Card details go directly to Stripe; we never see full card numbers.
        </li>
        <li>
          <strong>Activity times:</strong> when each staff account and each
          practice last used OpenVPM Cloud, updated at most about once an hour.
          We use these to count weekly and monthly active users and practices.
          Each update replaces the previous time; we do not keep a history of
          your sessions this way.
        </li>
        <li>
          <strong>Service logs:</strong> technical logs and error reports that
          help us keep the service reliable and secure.
        </li>
        <li>
          <strong>Email preference data:</strong> a keyed recipient identifier,
          optional-email choices, and delivery and audit events used to honor
          opt-outs without placing the raw address in the global preference
          ledger.
        </li>
        <li>
          <strong>Website and product analytics:</strong> on our websites and
          in OpenVPM Cloud we use Vercel Web Analytics, which counts page views
          and a short list of named product steps (such as &quot;started
          signup&quot;) without setting cookies. It loads without a separate
          consent prompt. Pages that carry one-time links, such as consent
          signing and photo capture, are left out.
        </li>
        <li>
          <strong>Anonymous journey id:</strong> to understand which pages lead
          people to try the demo and start a clinic, your browser keeps a
          random id in its local storage and sends it with those product steps
          to our own database. Each step records its name, the page path
          (without query strings or record ids), where you came from (for
          example a campaign name), and coarse choices such as the kind of
          clinic you picked. It never includes your email or any clinical
          information. If you sign up, the id and where you came from are
          saved with your new practice.
        </li>
        <li>
          <strong>Demo visitors:</strong> to enter the hosted demo you give an
          email address. We keep it with when you visited and which parts of
          the demo you opened, to block spam and repeat abuse and, as the demo
          page says, to send a few follow-up emails (at most four, within
          about three weeks). Every one of those emails lets you opt out, and
          the demo itself contains only made-up clinic data.
        </li>
        <li>
          <strong>Scribe recordings:</strong> if your clinic turns on Scribe,
          visit audio is sent in short pieces to our speech-to-text provider
          and dropped once its text comes back; we never store the audio. The
          transcript is kept with the visit only until the note is finalized,
          Scribe is turned off, or 24 hours after the last recording,
          whichever comes first. Recording starts only after the clinician
          confirms everyone in the room knows and agrees. For billing we keep
          how many seconds were recorded, never the words, for 30 days.
        </li>
      </ul>

      <h2>Self-hosted installations</h2>
      <p>
        When a clinic runs OpenVPM on its own servers, its records stay there
        and we receive nothing by default. An administrator can choose to
        turn on <em>Share anonymous usage statistics</em> in Settings. The
        installation then sends at most one report a day: a random
        installation id, the OpenVPM and Node.js versions, the country the
        clinic chose, rough counts in ranges (such as 6&ndash;20 staff), and
        which tools are in use. Reports never contain names, emails, free
        text, or any client, patient, or medical record, and we do not store
        the sender&apos;s IP address. OpenVPM Cloud never sends these reports.
        The{" "}
        <a href="https://github.com/evangauer/openvpm/blob/main/docs/telemetry.md">
          usage statistics documentation
        </a>{" "}
        lists every field and explains how to turn it off.
      </p>

      <h2>How we use data</h2>
      <ul>
        <li>To provide, secure, and improve the service.</li>
        <li>
          To send messages you ask us to send (appointment reminders, client
          messages, receipts) and account emails.
        </li>
        <li>
          To power optional AI features, including the assistant and Scribe.
          AI requests are processed by our AI provider to answer the request;
          we do not let providers train their models on your practice data.
        </li>
        <li>
          To understand how OpenVPM is used: how many clinics and staff are
          active, in which countries, and which features they rely on, so we
          can decide what to build next.
        </li>
        <li>We do not sell personal data. We do not run ads.</li>
      </ul>

      <h2>Who helps us run the service</h2>
      <p>
        We use a small set of service providers to operate OpenVPM Cloud. Each
        processes data only to provide their service to us.
      </p>
      <ul>
        <li>
          <strong>Hosting and web analytics:</strong> Vercel.
        </li>
        <li>
          <strong>Database:</strong> Supabase (managed PostgreSQL).
        </li>
        <li>
          <strong>File storage:</strong> private cloud object storage for
          uploaded files and attachments.
        </li>
        <li>
          <strong>Payments:</strong> Stripe, for OpenVPM subscriptions and for
          card payments a clinic accepts from its clients.
        </li>
        <li>
          <strong>Email delivery:</strong> Resend.
        </li>
        <li>
          <strong>Text messages:</strong> Telnyx.
        </li>
        <li>
          <strong>AI features:</strong> Google Cloud Vertex AI, for the
          assistant and for Scribe&apos;s transcription and note drafting.
        </li>
      </ul>

      <h2>Retention and deletion</h2>
      <ul>
        <li>
          Practice records stay as long as your account is active. Your
          practice controls its own retention duties for medical records.
        </li>
        <li>
          You can export everything at any time from Settings, and an admin
          can request account deletion in the product. After closure we keep
          data exportable for at least 60 days, then delete it from live
          systems and let backups age out.
        </li>
        <li>
          We retain email opt-out and delivery evidence as needed to keep
          honoring recipient choices and prevent unwanted email.
        </li>
      </ul>

      <h2>Security</h2>
      <p>
        Data is encrypted in transit, access is role-based, every practice is
        isolated at the database layer with row-level security, and hosted
        data is backed up regularly. No system is perfectly secure, but we
        treat your records like the medical data they are. If a breach ever
        affects your data, we will notify you as the law requires.
      </p>

      <h2>Cookies and browser storage</h2>
      <p>
        We use only the cookies needed for secure sign-in (including
        recognizing a device you have signed in from before), the client
        portal, and entering the demo. Advertising cookies are never used. The anonymous journey id
        described above lives in your browser&apos;s local storage; clearing
        this site&apos;s data removes it.
      </p>

      <h2>Your choices</h2>
      <ul>
        <li>Export your data at any time.</li>
        <li>Request deletion of your account and data.</li>
        <li>
          Turn optional OpenVPM product, trial, research, and feedback email off
          from any such email or from Practice Info in Settings. This choice
          does not apply to required security, billing, and service notices.
        </li>
        <li>
          Clear this site&apos;s data in your browser to reset the anonymous
          journey id.
        </li>
        <li>
          If you run OpenVPM yourself, keep usage statistics off (the default),
          turn them off in Settings at any time, or remove the option with{" "}
          <code>TELEMETRY_DISABLED=true</code>.
        </li>
        <li>
          Pet owners: your vet&apos;s practice controls your records. Contact
          the practice for questions, corrections, or deletion.
        </li>
      </ul>

      <h2>Changes and contact</h2>
      <p>
        If we change this policy in a way that matters, we will tell you by
        email or in the product first. Questions or requests:
        hello@openvpm.com.
      </p>
    </>
  );
}
