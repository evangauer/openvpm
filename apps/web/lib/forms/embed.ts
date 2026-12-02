/*
 * How a clinic shares a published form: its link, and HTML to paste into
 * the clinic's own website. The embed is an iframe; a few lines of script
 * let the form set the frame's height and scroll the page to a problem, and
 * accept messages only from that frame and this app's origin. If a site
 * builder strips the script, the form still works in a fixed-height frame.
 */

export function formUrl(origin: string, linkId: string): string {
  return `${origin.replace(/\/$/, "")}/f/${linkId}`;
}

const escapeAttribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function formEmbedSnippet(origin: string, linkId: string, title: string): string {
  const base = origin.replace(/\/$/, "");
  const frameId = `openvpm-form-${linkId}`;
  return [
    `<iframe id="${frameId}" src="${formUrl(base, linkId)}?embed=1" title="${escapeAttribute(title)}" style="width:100%;border:0;height:900px" loading="lazy"></iframe>`,
    "<script>",
    "(function () {",
    `  var frame = document.getElementById(${JSON.stringify(frameId)});`,
    '  window.addEventListener("message", function (event) {',
    `    if (event.source !== frame.contentWindow || event.origin !== ${JSON.stringify(base)}) return;`,
    "    var data = event.data || {};",
    '    if (data.type === "openvpm:form-height" && data.value > 0) frame.style.height = data.value + "px";',
    '    if (data.type === "openvpm:form-show") {',
    "      var top = frame.getBoundingClientRect().top + window.scrollY + (data.value || 0) - 80;",
    '      window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });',
    "    }",
    "  });",
    "})();",
    "</script>",
  ].join("\n");
}
