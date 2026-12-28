/**
 * Search crawlers, link previews, AI readers and page testers that run our
 * visitor script, so they would otherwise be counted as people.
 *
 * This only reads the name a client gives itself. A bot posing as a normal
 * browser still counts, and so does a request without a name, because dropping
 * a real visitor is worse than counting a bot. "Cubot" is a phone brand. A name
 * wrapped in quote marks was pasted into a script; browsers never send one.
 */
const KNOWN_BOT =
  /^["']|(?<!cu)bot|crawl|spider|slurp|headless|lighthouse|externalagent|externalhit|webindexer|notebooklm/i;

export function isKnownBot(userAgent: string | null | undefined): boolean {
  return Boolean(userAgent && KNOWN_BOT.test(userAgent));
}
