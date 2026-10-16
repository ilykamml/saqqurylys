const localOrigin = "https://catalogue.invalid";

/** Catalogue return locations must stay on the local catalogue route. */
export function catalogueLocation(value: string): string | null {
  if (!value.startsWith("/") || value.includes("\\")) return null;
  try {
    const url = new URL(value, localOrigin);
    return url.origin === localOrigin && url.pathname === "/" ? `${url.pathname}${url.search}${url.hash}` : null;
  } catch { return null; }
}

/** Restore only the local catalogue or document pages, skipping same-document version hops. */
export function documentReturnLocation(value: string, excludedPath?: string): string | null {
  let current = value;
  for (;;) {
    if (!current.startsWith("/") || current.includes("\\")) return null;
    try {
      const url = new URL(current, localOrigin);
      if (url.origin !== localOrigin || url.pathname !== "/" && !/^\/(?:projects|reports|companies|materials)\/[^/]+$/.test(url.pathname)) return null;
      if (url.pathname !== excludedPath) return `${url.pathname}${url.search}${url.hash}`;
      const from = url.searchParams.get("from");
      if (!from || from === current) return null;
      current = from;
    } catch { return null; }
  }
}

/** Follow the explicit document return chain without retaining a global last-used catalogue. */
export function catalogueOrigin(value: string): string | null {
  let current = value;
  for (;;) {
    const catalogue = catalogueLocation(current);
    if (catalogue) return catalogue;
    const document = documentReturnLocation(current);
    if (!document) return null;
    const from = new URL(document, localOrigin).searchParams.get("from");
    if (!from || from === current) return null;
    current = from;
  }
}

export function catalogueCardLocation(from: string, id: string, page: number): string {
  const url = new URL(catalogueLocation(from) ?? "/", localOrigin);
  if (page > 1) url.searchParams.set("page", String(page));
  else url.searchParams.delete("page");
  url.hash = `catalogue-${encodeURIComponent(id)}`;
  return `${url.pathname}${url.search}${url.hash}`;
}
