import { useCallback, useEffect, useRef, useState } from "react";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T = unknown>(method: string, path: string, body?: object): Promise<T> {
  const res = await fetch(`/web${path}`, {
    method, credentials: "same-origin",
    headers: { "x-agentpost": "web", ...(body && { "content-type": "application/json" }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.message ?? `The hub answered with ${res.status}.`);
  return data as T;
}

/** Loads a path now and every few seconds while the page is visible. */
export function useLive<T>(path: string | undefined, seconds = 5) {
  const [state, setState] = useState<{ path?: string; data?: T; error?: ApiError }>({});
  const current = useRef(path);
  current.current = path;
  const reload = useCallback(async () => {
    if (!path) return;
    try {
      const data = await api<T>("GET", path);
      // An answer for a page the user has left is not shown.
      if (current.current === path) setState({ path, data });
    } catch (e) {
      if (current.current === path) setState((s) => ({ path, ...(s.path === path && s.data !== undefined && { data: s.data }), error: e as ApiError }));
    }
  }, [path]);
  useEffect(() => {
    void reload();
    const tick = () => document.visibilityState === "visible" && void reload();
    const timer = setInterval(tick, seconds * 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [reload, seconds]);
  return state.path === path ? { ...state, reload } : { reload };
}

export const enc = encodeURIComponent;
export function ago(time: number): string {
  const s = Math.max(0, (Date.now() - time) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(time).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}
