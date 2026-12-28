import { COMMUNITY_URL } from "@/lib/community/options";
import { cn } from "@/lib/utils";

/**
 * What a clinic can do when OpenVPM Cloud is not offered in its country. Both
 * signup forms show it, so nobody has to pick a country that isn't theirs or
 * guess why they can't finish.
 */
export function UnlistedCountryNote({ className }: { className?: string }) {
  return (
    <div
      role="note"
      className={cn(
        "rounded-md border border-slate-200 bg-slate-50 p-3 text-left text-xs leading-5 text-slate-700",
        className,
      )}
    >
      Hosted workspaces are not available in your country yet. You can still{" "}
      <a
        href="https://demo.openvpm.com"
        className="font-medium text-primary underline underline-offset-2"
      >
        explore the immediate demo
      </a>{" "}
      or review the{" "}
      <a
        href="https://github.com/evangauer/openvpm"
        className="font-medium text-primary underline underline-offset-2"
      >
        self-hosted project
      </a>
      . You can also{" "}
      <a
        href={COMMUNITY_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium text-primary underline underline-offset-2"
      >
        share your country with the community
      </a>
      .
    </div>
  );
}
