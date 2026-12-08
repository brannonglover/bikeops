"use client";

import { useEffect } from "react";

const HIDE_AFTER_MS = 800;

/**
 * Shows the scrollbar of any `.scrollbar-autohide` element while it scrolls,
 * and hides it again shortly after scrolling stops.
 */
export function ScrollbarAutoHide() {
  useEffect(() => {
    const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

    const onScroll = (event: Event) => {
      const el = event.target;
      if (!(el instanceof Element) || !el.classList.contains("scrollbar-autohide")) return;
      el.classList.add("is-scrolling");
      clearTimeout(timers.get(el));
      timers.set(
        el,
        setTimeout(() => el.classList.remove("is-scrolling"), HIDE_AFTER_MS),
      );
    };

    // Scroll events don't bubble, so listen in the capture phase.
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, { capture: true });
  }, []);

  return null;
}
