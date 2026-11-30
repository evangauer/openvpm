import { inspectState, InspectionError, parseInspectArguments } from "./inspect.js";

try {
  if (process.argv.slice(2).includes("--help")) {
    console.info("Usage: receptionist inspect [--state-dir PATH] [--call-id UUID] [--include-provider-ids]\nRead-only local recovery inventory. Does not contact OpenVPM or the provider, display call content, or change records. Provider identifiers are hidden unless explicitly requested.");
  } else {
    const { directory, options } = parseInspectArguments(process.argv.slice(2), process.env);
    console.info(JSON.stringify(await inspectState(directory, options), null, 2));
  }
} catch (error) {
  const safe = error instanceof InspectionError ? error : new InspectionError("inspection_failed", "Inspection failed. Check the private state volume and permissions. No recovery changes were requested.");
  console.error(JSON.stringify({ error: safe.code, message: safe.message }));
  process.exitCode = 1;
}
