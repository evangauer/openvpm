"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import { useSearchParams } from "next/navigation";
import { signIn } from "next-auth/react";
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

export function DemoLogin() {
  const searchParams = useSearchParams();
  const visitorId = useFunnelVisitorId();
  const nextPath = safeAuthNextPath(searchParams.get("next"), "/demo-start");
  const attribution = useMemo(
    () => demoAttributionFromSearchParams(searchParams),
    [searchParams],
  );
  const landingTracked = useRef(false);
  const [previewTab, setPreviewTab] =
    useState<(typeof previewTabs)[number]["id"]>("whiteboard");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const submitting = useRef(false);
  useEffect(() => {
    if (landingTracked.current) return;
    landingTracked.current = true;
    // The funnel endpoint drops query strings from paths, so where the
    // visitor came from travels as explicit, validated fields.
    trackFunnelEvent(FUNNEL_EVENTS.demoLand, attribution);
    trackFunnelEvent(FUNNEL_EVENTS.demoGateViewed);
  }, [attribution]);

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
      window.location.assign(nextPath);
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
