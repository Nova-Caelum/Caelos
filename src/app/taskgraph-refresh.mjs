// Browser-local coordination only: this is polling, not a push subscription.
export function createRefreshCoordinator() {
  let writeEpoch = 0;
  let pauseEpoch = 0;
  let writes = 0;
  let pauses = 0;
  const listeners = new Set();
  const notify = () => { for (const listener of listeners) listener(); };
  const blocked = () => writes > 0 || pauses > 0;
  return {
    blocked,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    refresh() { if (!blocked()) notify(); },
    pause() {
      pauses++; pauseEpoch++;
      let released = false;
      return () => {
        if (released) return;
        released = true; pauses--; pauseEpoch++;
        if (!blocked()) notify();
      };
    },
    async write(action) {
      writes++; writeEpoch++;
      try { return await action(); }
      finally {
        writes--; writeEpoch++;
        // Let the mutation caller apply its result before canonical reconciliation.
        queueMicrotask(() => queueMicrotask(() => { if (!blocked()) notify(); }));
      }
    },
    ticket(background) {
      const write = writeEpoch;
      const pause = pauseEpoch;
      return () => write === writeEpoch && writes === 0 &&
        (!background || (pause === pauseEpoch && !blocked()));
    },
  };
}

// Each mounted query owns a scope. Explicit reads supersede earlier reads;
// automatic triggers coalesce while a read is pending. Disposal rejects late results.
export function createReadScope(coordinator) {
  let generation = 0;
  let active = true;
  let pending = 0;
  let queued;
  const scope = {
    activate() { active = true; },
    dispose() { active = false; generation++; },
    async run(options, background = false) {
      if (!active || (background && coordinator.blocked())) return;
      if (background && pending) { queued = options; return; }
      const { read, apply, fail, loading } = options;
      const request = ++generation;
      const current = () => active && request === generation;
      const fresh = coordinator.ticket(background);
      pending++;
      if (!background) loading?.(true);
      try {
        const result = await read();
        if (current() && fresh()) apply(result);
      } catch (error) {
        if (current() && fresh()) fail(error);
      } finally {
        pending--;
        if (current() && !background) loading?.(false);
        if (!pending && queued) {
          const next = queued; queued = undefined;
          void scope.run(next, true);
        }
      }
    },
  };
  return scope;
}

export function attachForegroundRefresh(coordinator, win, doc, online = () => win.navigator.onLine) {
  const refresh = () => { if (doc.visibilityState === "visible" && online()) coordinator.refresh(); };
  const timer = win.setInterval(refresh, 30_000);
  win.addEventListener("focus", refresh);
  win.addEventListener("online", refresh);
  doc.addEventListener("visibilitychange", refresh);
  // A drag can reorder local rows before a network write starts.
  let releaseDrag;
  const startDrag = () => { releaseDrag ??= coordinator.pause(); };
  const endDrag = () => { releaseDrag?.(); releaseDrag = undefined; };
  doc.addEventListener("dragstart", startDrag, true);
  doc.addEventListener("dragend", endDrag, true);
  win.addEventListener("blur", endDrag);
  return () => {
    win.clearInterval(timer);
    win.removeEventListener("focus", refresh);
    win.removeEventListener("online", refresh);
    doc.removeEventListener("visibilitychange", refresh);
    doc.removeEventListener("dragstart", startDrag, true);
    doc.removeEventListener("dragend", endDrag, true);
    win.removeEventListener("blur", endDrag);
    endDrag();
  };
}

export const taskGraphRefresh = createRefreshCoordinator();
