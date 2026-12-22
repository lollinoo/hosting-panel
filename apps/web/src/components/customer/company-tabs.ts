"use client";

import { useEffect, useRef } from "react";

const switchKey = "hp-company";

/** Sibling tabs share the cookie, while their mounted layouts retain the previous company. */
export function useCompanyTabs() {
  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    const changes = typeof BroadcastChannel === "function" ? new BroadcastChannel(switchKey) : null;
    channel.current = changes;
    const refresh = () => window.location.replace("/apps");
    const storage = (event: StorageEvent) => {
      if (event.key === switchKey) refresh();
    };
    if (changes) changes.onmessage = refresh;
    else window.addEventListener("storage", storage);
    // A switch during hydration precedes the listener. Keep only the time of the last switch.
    try {
      const last = Number(window.localStorage.getItem(switchKey));
      if (last > window.performance.timeOrigin && last <= Date.now()) refresh();
    } catch {
      // Storage may be disabled.
    }
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("storage", storage);
      window.removeEventListener("pageshow", restore);
      changes?.close();
      channel.current = null;
    };
  }, []);
  return () => {
    try {
      window.localStorage.setItem(switchKey, String(Date.now()));
    } catch {
      // BroadcastChannel still reaches mounted tabs.
    }
    channel.current?.postMessage("changed");
  };
}

export function CompanyTabs() {
  useCompanyTabs();
  return null;
}
