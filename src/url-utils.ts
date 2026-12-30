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

/** Uppercase percent-encoded hex octets without decoding reserved delimiters. */
export function normalizePercentEncoding(value: string): string {
  return value.replace(/%[0-9a-f]{2}/gi, (escaped) => escaped.toUpperCase());
}

/** Normalize a URL pathname for prefix matching / deduplication (strip trailing slashes except root). */
export function normalizeNonRootPath(pathname: string): string {
  if (pathname.length <= 1) return pathname;
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}
