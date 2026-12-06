import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { attachForegroundRefresh, createReadScope, taskGraphRefresh } from "./taskgraph-refresh.mjs";

export function useTaskGraphRefreshHost(enabled: boolean) {
  useEffect(() => {
    if (enabled) return attachForegroundRefresh(taskGraphRefresh, window, document);
  }, [enabled]);
}

export function useRefreshPause(paused: boolean) {
  useLayoutEffect(() => {
    if (paused) return taskGraphRefresh.pause();
  }, [paused]);
}

/** Read fresh data without remounting rows or changing the reader's view state. */
export function useLiveQuery<T>(identity: string, options: {
  read: () => Promise<T>;
  apply: (value: T) => void;
  fail: (error: unknown) => void;
  loading?: (loading: boolean) => void;
}, automatic = true) {
  const latest = useRef(options);
  latest.current = options;
  const scope = useMemo(() => createReadScope(taskGraphRefresh), [identity]);
  const load = useCallback(() => scope.run(latest.current), [scope]);
  useLayoutEffect(() => {
    scope.activate();
    return () => scope.dispose();
  }, [scope]);
  useEffect(() => {
    void load();
    if (automatic) return taskGraphRefresh.subscribe(() => {
      if (document.visibilityState === "visible" && navigator.onLine) {
        void scope.run(latest.current, true);
      }
    });
  }, [automatic, load, scope]);
  return load;
}
