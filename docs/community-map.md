# OpenVPM around the world

[Put yourself on the map](https://app.openvpm.com/community) or [explore the community globe](https://openvpm.com/#community).

Anyone exploring OpenVPM, building on a fork, piloting it or running a clinic can check in once. The form is optional. Skipping it leaves setup, billing and [usage statistics](telemetry.md) unchanged. Forks and downloads do not submit check-ins.

[Preview the form on mobile](media/community-check-in.png)

## What gets shared

1. Choose a country or territory and the activity that best describes you. The list is independent of Cloud availability.
2. Leave map permission unchecked for a private response. Check it if the team may include your country on the public globe after review. The activity and response counts stay private either way.
3. Send the check-in and save the removal code. Anyone with this code can withdraw the answer. OpenVPM cannot recover a lost code.

The setup and Settings links open the hosted form in a new tab without a referrer. Simply opening the form does not submit a check-in. It does not request a staff session or load the app’s analytics script. Normal web requests still reach the hosting provider, which can see network information.

When you submit, the browser sends the two-letter country code, activity, permission, a random single-use receipt and the action to `POST /api/community/check-in`. The request omits cookies. The database stores the three answers and a digest of the receipt. No account, installation ID, clinic or patient fields are accepted. A separate request limiter uses a daily keyed digest of the network address. There is no ongoing reporting.

## Removing a response

Return to [the form](https://app.openvpm.com/community), select **Remove a previous check-in**, enter the code and confirm. Removal clears both answers and permission. The receipt digest remains to prevent a delayed retry from restoring the answer. No receipt goes in the URL.

The public globe is maintained separately. Changes take effect on the next reviewed website update. Other people or independent public projects may still support a country’s inclusion.

## Operator review

Open **Platform Admin → Community check-ins** and refresh before reviewing a globe change. Counts are voluntary self-reports and may include repeats. They cannot establish how many clinics or unique installations are active.

- Only consider a country from this source while its **Map permissions** count is positive. Review unusual spikes. Keep activity, counts and all private answers out of the website, commits and public issues.
- Label an approved country as a community check-in. Use independent evidence for a project, a reported clinic or verified Cloud visits. Never promote a self-report to verified use.
- Recheck every marker sourced from check-ins on each review. Remove it if the country disappears from the table or permission falls to zero, unless another source supports it. Publication requires a reviewed change to the website. The form never updates the globe directly.

## Deployment

Apply the additive migration and the repository’s RLS policies before the app update. Only the hosted application with `HOSTED_BILLING_ENABLED=true` and demo mode off accepts responses. Self-hosted installations and the demo do not accept submissions by default. Leave the existing hosting settings alone when deploying a self-hosted clinic.

The public endpoint accepts only the two strict, size-limited JSON actions. Reporting uses the platform operator gate and returns country aggregates. Tenant access is denied by row-level security. The feature is independent of the telemetry ingestion endpoint.
