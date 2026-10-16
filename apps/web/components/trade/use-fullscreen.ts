"use client";

import { useCallback, useEffect, useState, type RefObject } from "react";

/**
 * Fullscreen for one element. Uses the Fullscreen API where it exists and works; otherwise (iPhone Safari,
 * embedded browsers, a refused request) it falls back to an in-page overlay that fills the viewport.
 */
export function useFullscreen(ref: RefObject<HTMLElement | null>) {
  const [native, setNative] = useState(false);
  const [overlay, setOverlay] = useState(false);

  useEffect(() => {
    const onChange = () => setNative(document.fullscreenElement !== null && document.fullscreenElement === ref.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [ref]);

  useEffect(() => {
    if (!overlay) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // The chart uses Escape first to cancel a drawing or a selection.
      if (event.key === "Escape" && !event.defaultPrevented) setOverlay(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.documentElement.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.documentElement.style.overflow = "";
    };
  }, [overlay]);

  const toggle = useCallback(async () => {
    if (overlay) return setOverlay(false);
    if (document.fullscreenElement) return void (await document.exitFullscreen().catch(() => {}));
    const element = ref.current;
    if (element?.requestFullscreen && document.fullscreenEnabled) {
      try {
        await element.requestFullscreen({ navigationUI: "hide" });
        return;
      } catch {
        // Refused (permissions policy, no user gesture): use the overlay instead.
      }
    }
    setOverlay(true);
  }, [overlay, ref]);

  return { isFullscreen: native || overlay, overlay, toggle };
}
