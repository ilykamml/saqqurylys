"use client";

import { useEffect, useRef, type ReactNode } from "react";

const timing = { duration: 380, easing: "cubic-bezier(.22,.75,.2,1)" };

const animatedElements = new WeakMap<Element, Animation>();

/** One owned gesture per element; changing the OS preference also stops it mid-flight. */
export function animateMotion(element: Element | null, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
  if (!element || typeof element.animate !== "function") return;
  animatedElements.get(element)?.cancel();
  const media = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (media.matches) return;
  const animation = element.animate(keyframes, options);
  animatedElements.set(element, animation);
  const stop = () => { if (media.matches) animation.cancel(); };
  const release = () => {
    media.removeEventListener("change", stop);
    if (animatedElements.get(element) === animation) animatedElements.delete(element);
  };
  media.addEventListener("change", stop);
  void animation.finished.then(release, release);
  return animation;
}

/** Content is always readable before hydration and when motion is unavailable. */
export function moveIn(element: Element | null, direction: "up" | "left" | "right" = "up") {
  const transform = direction === "up" ? "translateY(20px)" : `translateX(${direction === "left" ? "-" : ""}28px)`;
  return animateMotion(element, [{ transform, clipPath: "inset(0 0 8% 0)" }, { transform: "translate(0)", clipPath: "inset(0)" }], timing);
}

export function MotionRegion({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const seen = new WeakSet<Element>();
    const pending = new Set<Element>();
    const animations = new Set<Animation>();
    const track = (animation: Animation | undefined) => {
      if (!animation) return;
      animations.add(animation);
      void animation.finished.then(() => animations.delete(animation), () => animations.delete(animation));
    };
    const observer = "IntersectionObserver" in window ? new IntersectionObserver(entries => {
      if (media.matches) return;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer?.unobserve(entry.target);
        pending.delete(entry.target);
        seen.add(entry.target);
        track(moveIn(entry.target));
      }
    }, { threshold: .08 }) : null;
    const register = (target: Element) => {
      // Tab panels own their directional reveal, rather than also moving every child.
      if (seen.has(target) || target.closest(".project-tab-panel")) return;
      pending.add(target);
      if (!media.matches) observer?.observe(target);
    };
    const discover = (scope: Element) => {
      if (!observer) return;
      if (scope.matches("[data-reveal]")) register(scope);
      for (const target of scope.querySelectorAll("[data-reveal]")) register(target);
    };
    const stop = () => {
      if (media.matches) {
        observer?.disconnect();
        animations.forEach(animation => animation.cancel());
        animations.clear();
      } else {
        pending.forEach(target => observer?.observe(target));
      }
    };
    const onCityToggle = (event: Event) => {
      const picker = event.target;
      if (!(picker instanceof HTMLDetailsElement) || !picker.matches(".city-picker")) return;
      const plane = picker.querySelector("summary > svg");
      const options = picker.querySelector(".city-options");
      track(animateMotion(plane, picker.open ? [
        { transform: "translate(0) rotate(0)" },
        { transform: "translate(-2px, 2px) rotate(-9deg)", offset: .22 },
        { transform: "translate(7px, -6px) rotate(9deg)", offset: .62 },
        { transform: "translate(0) rotate(0)" },
      ] : [
        { transform: "translate(6px, -5px) rotate(9deg)" },
        { transform: "translate(-2px, 1px) rotate(-6deg)", offset: .7 },
        { transform: "translate(0) rotate(0)" },
      ], { duration: picker.open ? 480 : 360, easing: timing.easing }));
      if (picker.open) {
        track(animateMotion(options, [
          { transform: "translateY(-6px) scaleY(.94)", clipPath: "inset(0 0 12% 0)" },
          { transform: "translateY(0) scaleY(1)", clipPath: "inset(0)" },
        ], { duration: 240, easing: timing.easing }));
      } else if (options) {
        animatedElements.get(options)?.cancel();
      }
    };
    discover(element);
    const mutations = new MutationObserver(records => {
      // Inspect only inserted branches; map updates must not rescan the whole page.
      for (const record of records) {
        for (const node of record.addedNodes) if (node instanceof Element && element.contains(node)) discover(node);
      }
      for (const target of pending) {
        if (element.contains(target)) continue;
        observer?.unobserve(target);
        pending.delete(target);
      }
      for (const animation of animations) {
        const target = (animation.effect as KeyframeEffect | null)?.target;
        if (target && !element.contains(target)) { animation.cancel(); animations.delete(animation); }
      }
    });
    mutations.observe(element, { childList: true, subtree: true });
    media.addEventListener("change", stop);
    element.addEventListener("toggle", onCityToggle, true);
    return () => {
      observer?.disconnect();
      mutations.disconnect();
      animations.forEach(animation => animation.cancel());
      animations.clear();
      media.removeEventListener("change", stop);
      element.removeEventListener("toggle", onCityToggle, true);
    };
  }, []);
  return <div ref={root} className="motion-region">{children}</div>;
}
