import type { Guide } from "../types";

export const aiReceptionist: Guide[] = [
  {
    slug: "ai-receptionist",
    title: "AI receptionist setup and call management",
    summary: "Connect a practice line, test and publish approved answers, then manage caller requests with your team.",
    category: "administration",
    area: "settings",
    audience: "Admins for setup; front desk, vets, techs, and admins for calls",
    minutes: 12,
    keywords: ["AI receptionist", "phone", "Grok Voice", "xAI", "SIP", "test call", "voice allowance", "callback", "handoff", "internal notes", "assignment", "pause", "draft", "published"],
    before: "An administrator manages setup for each practice location. Your hosting operator must connect the phone service first. Open [[AI Receptionist]] from the sidebar, or use its link in [[Settings]]. The receptionist saves messages and appointment requests; staff still confirm and book appointments.",
    steps: [
      {
        id: "connect",
        title: "Connect your line",
        body: [
          "Open [[Setup & settings]], choose the [[Practice location]], and start with [[Connect your line]]. Check that the number belongs to the intended location and that the voice worker is online.",
          "On hosted OpenVPM, your operator connects the phone service and configures the practice's voice allowance. If the page says setup is incomplete, give the displayed reason to your operator. This screen does not buy a number or move an existing number to another carrier.",
          "For self-hosted OpenVPM, the person running your installation connects your own xAI account, carrier, and persistent voice service. Provider credentials stay on the server. Follow the [operator connection guide](https://github.com/evangauer/openvpm/blob/main/docs/help/ai-receptionist.md) for deployment and connection details. Grok Voice is the supported voice provider in this setup; other providers are not selectable here.",
          "Keep a staffed line or voicemail configured as your carrier's fallback. Choose [[Continue to practice information]] to prepare the answers your receptionist will use.",
        ],
        important: "An online service reports a working connection to OpenVPM. It does not prove that your carrier can deliver calls or that a staff transfer works. Verify the telephone path with a real test call before routing client calls to it.",
      },
      {
        id: "practice-information",
        title: "Save approved practice information as a draft",
        body: [
          "In [[Practice information]], review the [[Opening greeting]] and [[Receptionist voice]]. The greeting should identify the receptionist as AI. Enter [[Opening hours and after-hours directions]] using the practice timezone shown on the form.",
          "Fill in [[Urgent and emergency contact instructions]] with your practice's approved contact or destination. Use [[Add a question]] to add an FAQ with an [[Approved answer]]. Put other approved directions, services, and policies in [[Additional approved information]].",
          "Set a [[Staff transfer number]] if a team member will answer handoffs. Use the country code and a destination that does not forward back to the receptionist. Leave it blank for messages and appointment requests only. Review [[Maximum call length (minutes)]] and [[Simultaneous practice calls]], then choose [[Save draft & continue]].",
          "Saving changes creates a draft. If answering is already enabled, ordinary callers continue to hear the published version until you test and publish the new draft. [[Unpublished changes]] means the draft and the live version differ.",
        ],
        important: "Use approved practice information, not patient records. The receptionist cannot assess a pet's urgency, diagnose, prescribe treatment, or confirm an appointment. Staff must handle those decisions.",
      },
      {
        id: "test",
        title: "Make and review a real test call",
        body: [
          "In [[Make a test call]], enter [[Your test caller number]] with its country code and choose [[Open test window]]. Use that exact phone to call the receptionist number before the displayed expiry. Opening the window does not place an outbound call or change your carrier routing.",
          "Only the registered test caller hears the draft. Other callers use the published version, or your carrier fallback when answering is paused. Listen to the greeting, interrupt with a question, and check hours, an FAQ, and emergency directions against your approved information.",
          "Leave a made-up message and callback number. If a transfer number is configured, ask to speak to staff and have a teammate answer. Otherwise, make an appointment request and check that the receptionist says staff must confirm it. Use synthetic details for the test.",
          "Finish the call. Under [[Review the completed test]], select the [[Completed test call]] and open [[Review test call in inbox]]. Check the saved message, contact details, transcript, and transfer result. Return to the test step, confirm only the checks you actually completed, and choose [[Approve test call]].",
          "Approval belongs to that saved draft version. If you save changed practice information, make and review a new call for the new version. Use [[Close test window]] when you no longer need the test access.",
        ],
        important: "Test calls use the real phone and voice services and count toward voice usage. A completed call alone is not approval: review what you heard and what reached the inbox before approving it.",
      },
      {
        id: "activate-and-pause",
        title: "Review, activate, and pause when needed",
        body: [
          "Open [[Review & activate]]. Check the connection readiness, version to publish, human handoff, call limits, and approved test. Resolve any incomplete checks, then choose [[Activate receptionist]]. For an already active location, choose [[Publish tested changes]] to replace the published answers with the tested draft.",
          "In [[Overview]], review each location's number, answering status, and service status. [[Answering enabled]] describes the configuration; [[Service online]] describes recent connection checks. Neither replaces checking a real call and your carrier fallback.",
          "To stop answering for a location, open its setup and choose [[Pause receptionist]]. Check any calls still in progress or recovery in the inbox. Pausing keeps saved calls, notes, and follow-up history; it does not configure the carrier's next destination.",
        ],
        important: "Keep your carrier fallback ready for paused, unavailable, over-limit, or over-capacity calls. Activation publishes OpenVPM configuration; it does not configure or validate the carrier's fallback routing.",
      },
      {
        id: "daily-follow-up",
        title: "Work the calls and messages queue",
        body: [
          "Open [[Calls & messages]]. The queue cards show live calls that need review, appointment requests, and calls needing attention. Search by name, phone number, or saved message, and filter by location or follow-up status. [[More filters]] adds call type, assignment, and date filters. Date filters use the practice timezone; displayed timestamps use your browser's timezone.",
          "Open a call to read its saved messages and requests. Use [[Follow-up owner]] to assign an active staff member and [[Start follow-up]] when work begins. Add what you did and the next step under [[Internal note]], then choose [[Add note]]. Notes stay with the practice team; they are not sent to the caller or used by the AI.",
          "Use [[Call caller]] to open your phone handler, or [[Copy phone number]] to copy the number. An appointment request is labeled [[Not booked]]. Choose [[Open schedule]], check availability, contact the caller, and book through your normal scheduling workflow. The request itself never creates an appointment.",
          "Expand [[Call transcript]] or [[Follow-up history]] when needed. Treat automatic transcription as a reference and confirm important details with the caller. For an uncertain transfer, check with your team before calling back: the caller may already be speaking with staff.",
          "After the call has ended and the team has addressed the request, choose [[Mark done]]. Use [[Reopen follow-up]] if more work is needed. Done changes the follow-up queue; it does not book a visit, end a phone call, or release a recovery reservation. The notes and history show who acted and when.",
        ],
        tip: "Test calls stay out of the normal live queue. To find one, use [[More filters]] → [[Call type]] → [[Test calls]], and choose [[All follow-ups]] if it has already been marked done. [[Copy call link]] lets another authorized teammate open the same call.",
      },
      {
        id: "usage",
        title: "Understand usage and remaining capacity",
        body: [
          "Open [[Usage]] for the UTC calendar month. [[Counted call time]] shows ended calls in the period. [[Reserved for calls]] holds capacity for active calls and pending recovery. Daily activity includes live and test calls and groups them by the UTC date the call started.",
          "If a call ends without verified duration, its full reserved maximum may be counted conservatively. A call crossing a month boundary keeps its reservation until its outcome is settled. These records manage capacity and are not a provider or carrier invoice.",
          "Hosted installations show [[Remaining allowance]]. A new call needs enough remaining capacity for its entire configured maximum length. Without a configured voice allowance, hosted answering stays paused. Voice usage is separate from the existing AI action allowance, and voice overage charges are not enabled.",
          "On self-hosted installations, your voice provider and phone carrier bill your own accounts. The call-time display is not a free allowance and does not replace those bills.",
        ],
      },
    ],
    faq: [
      ["Why can't I open a test window or activate?", "Check the readiness list in [[Setup & settings]]. A connected number, healthy service, approved practice information, and the applicable hosted allowance must be ready. Activation also needs an approved completed test for the current draft. Give connection or allowance errors to your hosting operator; use the [operator connection guide](https://github.com/evangauer/openvpm/blob/main/docs/help/ai-receptionist.md) for installation details."],
      ["Why did my test approval disappear after editing?", "Approval is tied to a saved draft version. Changed answers, hours, handoff settings, or limits need a new test and review before that version can be published. The previous published version continues serving ordinary callers while answering remains enabled."],
      ["Can the receptionist book an appointment or access a patient chart?", "No. It captures an appointment request for staff confirmation. Use [[Open schedule]] to follow your normal booking workflow. It does not read patient charts or provide clinical advice."],
      ["Why is Mark done disabled?", "The call has not ended yet. You can assign an owner and save notes while it is active or recovering. Wait for the call outcome, then mark the follow-up done once your team has addressed the request."],
      ["Why don't I see Setup & settings?", "Only practice administrators can change the receptionist configuration. Front desk staff, veterinarians, technicians, and administrators can work the call inbox. Viewer accounts do not have receptionist access."],
    ],
    next: "book-an-appointment",
  },
];
