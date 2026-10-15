"use client";

import { useEffect, useRef, type ReactNode } from "react";

const timing = { duration: 380, easing: "cubic-bezier(.22,.75,.2,1)" };

/** Content is always readable before hydration and when motion is unavailable. */
export function moveIn(element: Element | null, direction: "up" | "left" | "right" = "up") {
  if (!element || typeof element.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const transform = direction === "up" ? "translateY(20px)" : `translateX(${direction === "left" ? "-" : ""}28px)`;
  return element.animate([{ transform, clipPath: "inset(0 0 8% 0)" }, { transform: "translate(0)", clipPath: "inset(0)" }], timing);
}

export function MotionRegion({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = root.current;
    if (!element || !("IntersectionObserver" in window)) return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const seen = new WeakSet<Element>();
    const animations = new Set<Animation>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        const animation = moveIn(entry.target);
        if (animation) {
          animations.add(animation);
          void animation.finished.then(() => animations.delete(animation), () => animations.delete(animation));
        }
      }
    }, { threshold: .08 });
    const discover = () => {
      for (const target of element.querySelectorAll("[data-reveal]")) {
        if (seen.has(target)) continue;
        seen.add(target);
        if (!media.matches) observer.observe(target);
      }
    };
    const stop = () => { if (media.matches) { observer.disconnect(); animations.forEach(animation => animation.cancel()); animations.clear(); } else discover(); };
    discover();
    const mutations = new MutationObserver(discover);
    mutations.observe(element, { childList: true, subtree: true });
    media.addEventListener("change", stop);
    return () => { observer.disconnect(); mutations.disconnect(); animations.forEach(animation => animation.cancel()); media.removeEventListener("change", stop); };
  }, []);
  return <div ref={root} className="motion-region">{children}</div>;
}
