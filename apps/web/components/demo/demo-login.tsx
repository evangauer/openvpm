"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import { useSearchParams } from "next/navigation";
import { signIn, useSession } from "next-auth/react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  HeartPulse,
  Phone,
  ShieldCheck,
  Stethoscope,
} from "lucide-react";
import { PawMark } from "@/components/brand/paw-mark";
import { DEMO_ROLE_OPTIONS } from "@/lib/demo-role-switcher";
import { safeAuthNextPath } from "@/lib/auth-redirect";
import { signInToDemo } from "@/lib/demo-sign-in";
import {
  buildDemoLoginSignupUrl,
  cloudSignupAppOrigin,
  demoAttributionFromSearchParams,
  FUNNEL_EVENTS,
} from "@/lib/funnel-analytics";
import { trackFunnelEvent } from "@/lib/track-funnel-event";
import { getFunnelVisitorId, useFunnelVisitorId } from "@/lib/funnel-visitor";
import styles from "./demo-login.module.css";

const roleDetails = {
  admin: {
    description: "See the whole practice, from the team to the numbers.",
    icon: ShieldCheck,
  },
  veterinarian: {
    description: "Get to know a patient and explore their care.",
    icon: Stethoscope,
  },
  technician: {
    description: "Follow the treatment floor and keep visits moving.",
    icon: HeartPulse,
  },
  front_desk: {
    description: "Welcome patients and keep the day on track.",
    icon: Phone,
  },
};
const demoRoles = DEMO_ROLE_OPTIONS.map(({ value, label }) => ({
  id: value,
  label,
  ...roleDetails[value],
}));
const shots = {
  whiteboard: {
    src: "/demo/whiteboard.jpg",
    alt: "OpenVPM sample clinic: the clinic board",
    width: 1280,
    height: 800,
    fit: styles.productImageFill,
  },
  "visit-clinical-work": {
    src: "/demo/patient-record.jpg",
    alt: "OpenVPM sample clinic: a patient record",
    width: 1040,
    height: 448,
    fit: styles.productImageTop,
  },
};
const previewTabs = [
  { id: "whiteboard", label: "The clinic board" },
  { id: "visit-clinical-work", label: "The patient record" },
] as const;
function ProductImage({
  id,
  priority = false,
}: {
  id: keyof typeof shots;
  priority?: boolean;
}) {
  const shot = shots[id];
  return (
    <Image
      src={shot.src}
      alt={shot.alt}
      width={shot.width}
      height={shot.height}
      sizes="(max-width: 760px) 100vw, 65vw"
      priority={priority}
      className={`${styles.productImage} ${shot.fit}`}
    />
  );
}

/** Shown for the moment it takes to sign in from a link that names a role. */
function OpeningDemo() {
  return (
    <main id="main-content" className={styles.page}>
      <div className={styles.opening} role="status">
        <span className={styles.openingMark}>
          <PawMark className={styles.brandMark} />
        </span>
        <h1>Opening the sample clinic…</h1>
        <p>The pets and people are made up, so click whatever you like.</p>
      </div>
    </main>
  );
}

export function DemoLogin() {
  const searchParams = useSearchParams();
  const visitorId = useFunnelVisitorId();
  const nextPath = safeAuthNextPath(searchParams.get("next"), "/demo-start");
  const attribution = useMemo(
    () => demoAttributionFromSearchParams(searchParams),
    [searchParams],
  );
  // A link can name the role as well as the screen, so one click on a tool
  // lands on the tool. If that fails, the visitor picks a role here instead.
  const linkedRole = demoRoles.find(
    ({ id }) => id === searchParams.get("role"),
  );
  const { data: session, status: sessionStatus } = useSession();
  const linkFollowed = useRef(false);
  const landingTracked = useRef(false);
  const gateTracked = useRef(false);
  const [previewTab, setPreviewTab] =
    useState<(typeof previewTabs)[number]["id"]>("whiteboard");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const submitting = useRef(false);
  const opening = Boolean(linkedRole) && !error;
  useEffect(() => {
    if (landingTracked.current) return;
    landingTracked.current = true;
    // The funnel endpoint drops query strings from paths, so where the
    // visitor came from travels as explicit, validated fields.
    trackFunnelEvent(FUNNEL_EVENTS.demoLand, attribution);
  }, [attribution]);
  useEffect(() => {
    if (opening || gateTracked.current) return;
    gateTracked.current = true;
    trackFunnelEvent(FUNNEL_EVENTS.demoGateViewed);
  }, [opening]);
  useEffect(() => {
    if (!linkedRole || sessionStatus === "loading" || linkFollowed.current) {
      return;
    }
    linkFollowed.current = true;
    // Already in as this person. Signing in again would only use up one of the
    // sign-ins this address gets each hour.
    if (session?.user.role === linkedRole.id) window.location.replace(nextPath);
    else void enterDemo(linkedRole);
  });

  async function enterDemo(role: (typeof demoRoles)[number]) {
    if (submitting.current) return;
    submitting.current = true;
    setLoading(true);
    setError("");
    try {
      await signInToDemo(
        {
          role: role.id,
          anonymousId: visitorId ?? getFunnelVisitorId() ?? undefined,
        },
        { fetch, signIn },
      );
      // Going back should reach the page with the link, not open the demo again.
      if (linkedRole) window.location.replace(nextPath);
      else window.location.assign(nextPath);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "The demo is temporarily unavailable. Please try again.",
      );
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  }
  if (opening) return <OpeningDemo />;
  return (
    <main id="main-content" className={styles.page}>
      <header className={styles.header}>
        <a
          href="https://openvpm.com"
          aria-label="OpenVPM home"
          className={styles.brand}
        >
          <span>
            <PawMark className={styles.brandMark} />
          </span>
          OpenVPM
        </a>
        <a href="https://openvpm.com" className={styles.backLink}>
          <ArrowLeft size={15} aria-hidden="true" /> Back to website
        </a>
      </header>
      <div className={styles.split}>
        <section className={styles.formPanel} aria-label="Demo setup">
          <div className={styles.formInner}>
            <h1>A day in your shoes.</h1>
            <p className={styles.intro}>
              Walk through OpenVPM with a clinic full of sample data. Who
              would you like to be?
            </p>
            <div className={styles.roles}>
              {demoRoles.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    className={styles.role}
                    disabled={loading}
                    onClick={() => void enterDemo(item)}
                  >
                    <span className={styles.roleIcon}>
                      <Icon
                        size={22}
                        strokeWidth={1.7}
                        aria-hidden="true"
                      />
                    </span>
                    <span>
                      <strong>{item.label}</strong>
                      <span className={styles.roleDescription}>
                        {item.description}
                      </span>
                    </span>
                    <ArrowRight
                      size={18}
                      className={styles.roleArrow}
                      aria-hidden="true"
                    />
                  </button>
                );
              })}
            </div>
            <p className={styles.reassurance}>
              <Check size={15} aria-hidden="true" />
              No email or credit card required.
            </p>
            {loading && <p role="status">Opening demo…</p>}
            {error && <p role="alert" className={styles.error}>{error}</p>}
            <p className={styles.startClinic}>
              Ready for your own workspace?{" "}
              <a
                href={buildDemoLoginSignupUrl(attribution, {
                  appOrigin: cloudSignupAppOrigin(),
                  visitorId,
                })}
                onClick={() =>
                  trackFunnelEvent(FUNNEL_EVENTS.demoCtaStartClinic, {
                    tool: "login",
                    path: "/login",
                  })
                }
              >
                Start my clinic
              </a>
            </p>
          </div>
        </section>

        <aside className={styles.showcase} aria-label="A look inside OpenVPM">
          <div className={styles.showcaseCopy}>
            <span className={styles.liveDot} aria-hidden="true" />A LITTLE LOOK
            INSIDE
            <h2>
              A whole clinic.
              <br />
              Ready to explore.
            </h2>
            <p>
              Patients to meet. Visits to follow.
              <br />
              See how the day comes together in OpenVPM.
            </p>
          </div>
          <div className={styles.previewWindow}>
            <div className={styles.browserBar}>
              <span className={styles.browserDots} aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <div
                className={styles.previewTabs}
                role="group"
                aria-label="Product preview"
              >
                {previewTabs.map((tab) => (
                  <button
                    key={tab.id}
                    aria-pressed={previewTab === tab.id}
                    onClick={() => setPreviewTab(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>
            <ProductImage id={previewTab} priority />
          </div>
        </aside>
      </div>
    </main>
  );
}
