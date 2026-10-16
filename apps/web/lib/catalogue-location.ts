const localOrigin = "https://catalogue.invalid";

/** Catalogue return locations must stay on the local catalogue route. */
export function catalogueLocation(value: string): string | null {
  if (!value.startsWith("/") || value.includes("\\")) return null;
  try {
    const url = new URL(value, localOrigin);
    return url.origin === localOrigin && url.pathname === "/" ? `${url.pathname}${url.search}${url.hash}` : null;
  } catch { return null; }
}

export function catalogueCardLocation(from: string, id: string, page: number): string {
  const url = new URL(catalogueLocation(from) ?? "/", localOrigin);
  if (page > 1) url.searchParams.set("page", String(page));
  else url.searchParams.delete("page");
  url.hash = `catalogue-${encodeURIComponent(id)}`;
  return `${url.pathname}${url.search}${url.hash}`;
}
