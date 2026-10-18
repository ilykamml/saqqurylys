"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

export function CollectionRefresh({ active, refreshOnReturn = false }: { active: boolean; refreshOnReturn?: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!refreshOnReturn) return;
    const refresh = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    refresh();
    window.addEventListener("pageshow", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("pageshow", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [refreshOnReturn, router]);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [active, router]);
  return null;
}
