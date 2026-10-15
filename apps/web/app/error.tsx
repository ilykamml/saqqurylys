"use client";

import { useSearchParams } from "next/navigation";
import { dictionary, language } from "../lib/i18n";

export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const t = dictionary(language(useSearchParams().get("lang") ?? undefined));
  return <main id="main"><div role="alert" className="empty-state"><h1>{t.errorTitle}</h1><p>{t.errorHint}</p><button onClick={reset}>{t.tryAgain}</button></div></main>;
}
