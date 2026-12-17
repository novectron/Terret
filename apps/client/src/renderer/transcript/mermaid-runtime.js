/* Runs only in the sandboxed Mermaid frame, which has an opaque origin. */
window.addEventListener("message", async event => {
  if (event.source !== window.parent || event.data?.type !== "render") return;
  const { id, source, dark, font, background, fill, stroke, label } = event.data;
  try {
    mermaid.initialize({
      startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, htmlLabels: false,
      theme: "base", look: "classic", fontFamily: font, fontSize: 14,
      themeVariables: { darkMode: dark, background, primaryColor: fill, primaryBorderColor: stroke,
        primaryTextColor: label, textColor: label, lineColor: stroke },
    });
    const { svg } = await mermaid.render("transcript-mermaid-" + id, source, document.body);
    window.parent.postMessage({ id, svg }, "*");
  } catch {
    window.parent.postMessage({ id }, "*");
  }
});
