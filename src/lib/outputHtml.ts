// Sanitizing for HTML that notebooks produce. Class names get a prefix, so
// output can neither pick up nor break the app's own styles (Pygments, for
// one, uses names as short as "nb" and "k"). styles.css targets the prefixed
// names.
import DOMPurify from "dompurify";

export const OUTPUT_CLASS_PREFIX = "o-";

/** A dedicated instance so the hook never affects other DOMPurify users. */
const purify = DOMPurify(window);
purify.addHook("afterSanitizeAttributes", (node) => {
  const names = node.getAttribute?.("class");
  if (!names) return;
  node.setAttribute(
    "class",
    names
      .split(/\s+/)
      .filter(Boolean)
      .map((name) => OUTPUT_CLASS_PREFIX + name)
      .join(" "),
  );
});

const CONFIG = {
  CUSTOM_ELEMENT_HANDLING: {
    tagNameCheck: /^marimo-/,
    attributeNameCheck: /^(data-[\w-]+|object-id|random-id)$/,
    allowCustomizedBuiltInElements: false,
  },
  ADD_ATTR: ["object-id", "random-id", "target"],
  FORBID_TAGS: ["script", "style"],
};

export function sanitizeOutput(html: string): string {
  return purify.sanitize(html, CONFIG) as string;
}
