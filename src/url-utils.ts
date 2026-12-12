/** Strip scheme, query, fragment, and trailing slashes; lowercase only the host in domain/path rules. */
export function cleanDomains(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const domains = new Set<string>();
  for (const item of value) {
    const stripped = String(item ?? "").trim().replace(/^https?:\/\//i, "")
      .replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\s+/g, "");
    if (!stripped) continue;
    const slash = stripped.indexOf("/");
    domains.add(slash < 0 ? stripped.toLowerCase() : `${stripped.slice(0, slash).toLowerCase()}${stripped.slice(slash)}`);
  }
  return [...domains];
}

/** Ordinary fragments address a location in the document. Hash routes can select a different document. */
export function stripPageAnchor(url: URL): void {
  if (!url.hash.startsWith("#/") && !url.hash.startsWith("#!")) url.hash = "";
}
