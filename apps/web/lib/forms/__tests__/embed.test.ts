import { describe, expect, it } from "vitest";
import { formEmbedSnippet, formUrl } from "@/lib/forms/embed";

describe("sharing a form", () => {
  it("links to the public page", () => {
    expect(formUrl("https://app.example.com/", "new-client-abcdefghij")).toBe(
      "https://app.example.com/f/new-client-abcdefghij",
    );
  });

  it("embeds the form and trusts only messages from its own frame and origin", () => {
    const snippet = formEmbedSnippet("https://app.example.com", "new-client-abcdefghij", 'Welcome to "Oak" <Vet>');
    expect(snippet).toContain('src="https://app.example.com/f/new-client-abcdefghij?embed=1"');
    expect(snippet).toContain('title="Welcome to &quot;Oak&quot; &lt;Vet&gt;"');
    expect(snippet).toContain('event.source !== frame.contentWindow || event.origin !== "https://app.example.com"');
    expect(snippet).toContain("openvpm:form-height");
    expect(snippet).toContain("height:900px");
  });
});
