import assert from "node:assert/strict";
import test from "node:test";
import { createRefreshCoordinator, createReadScope, attachForegroundRefresh } from "../../src/app/taskgraph-refresh.mjs";

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = () => new Promise(resolve => setImmediate(resolve));

test("foreground interval is 30 seconds; focus/online/visibility obey hidden/offline and cleanup", () => {
  const coordinator = createRefreshCoordinator();
  const win = new EventTarget(); const doc = new EventTarget();
  let tick; let cleared = false; let reads = 0;
  win.navigator = { onLine: true }; doc.visibilityState = "visible";
  win.setInterval = (callback, ms) => { assert.equal(ms, 30_000); tick = callback; return 7; };
  win.clearInterval = id => { assert.equal(id, 7); cleared = true; };
  coordinator.subscribe(() => reads++);
  const detach = attachForegroundRefresh(coordinator, win, doc);
  tick(); win.dispatchEvent(new Event("focus")); assert.equal(reads, 2);
  doc.visibilityState = "hidden"; tick(); win.dispatchEvent(new Event("online")); assert.equal(reads, 2);
  doc.visibilityState = "visible"; win.navigator.onLine = false; tick(); assert.equal(reads, 2);
  win.navigator.onLine = true; win.dispatchEvent(new Event("online")); doc.dispatchEvent(new Event("visibilitychange")); assert.equal(reads, 4);
  doc.dispatchEvent(new Event("dragstart")); tick(); assert.equal(reads, 4);
  doc.dispatchEvent(new Event("dragend")); assert.equal(reads, 5);
  detach(); win.dispatchEvent(new Event("focus")); assert.equal(reads, 5); assert(cleared);
});

test("slow reads coalesce triggers and do not flicker loading during background refresh", async () => {
  const coordinator = createRefreshCoordinator(); const scope = createReadScope(coordinator);
  const slow = deferred(); const applied = []; const loading = []; let reads = 0;
  const options = { read: () => (++reads === 1 ? slow.promise : Promise.resolve("latest")), apply: row => applied.push(row), fail: assert.fail, loading: value => loading.push(value) };
  const first = scope.run(options, true);
  await scope.run(options, true); await scope.run(options, true); assert.equal(reads, 1);
  slow.resolve("first"); await first; await flush();
  assert.deepEqual(applied, ["first", "latest"]); assert.equal(reads, 2); assert.deepEqual(loading, []);
});

test("project switch/disposal and newer explicit reads reject late responses", async () => {
  const coordinator = createRefreshCoordinator(); const scope = createReadScope(coordinator);
  const slow = deferred(); const applied = [];
  const old = scope.run({ read: () => slow.promise, apply: row => applied.push(row), fail: assert.fail });
  await scope.run({ read: async () => "newer", apply: row => applied.push(row), fail: assert.fail });
  slow.resolve("old project"); await old; assert.deepEqual(applied, ["newer"]);
  const late = deferred(); const last = scope.run({ read: () => late.promise, apply: row => applied.push(row), fail: assert.fail });
  scope.dispose(); late.resolve("unmounted"); await last; assert.deepEqual(applied, ["newer"]);
  scope.activate(); await scope.run({ read: async () => "strict replay", apply: row => applied.push(row), fail: assert.fail });
  assert.deepEqual(applied, ["newer", "strict replay"]);
});

test("an editor opened during refresh invalidates that response and resumes once all editors close", async () => {
  const coordinator = createRefreshCoordinator(); const scope = createReadScope(coordinator); const slow = deferred(); const applied = [];
  const read = scope.run({ read: () => slow.promise, apply: row => applied.push(row), fail: assert.fail }, true);
  const closeA = coordinator.pause(); const closeB = coordinator.pause(); let refreshes = 0;
  coordinator.subscribe(() => refreshes++);
  slow.resolve("would reset draft"); await read; assert.deepEqual(applied, []);
  closeA(); assert.equal(refreshes, 0); closeB(); assert.equal(refreshes, 1); closeB(); assert.equal(refreshes, 1);
});

test("writes invalidate pending reads, failed/uncertain writes are never retried, and reconciliation follows settlement", async () => {
  const coordinator = createRefreshCoordinator(); const scope = createReadScope(coordinator); const slow = deferred(); const write = deferred(); let calls = 0; let refreshes = 0;
  const applied = []; const read = scope.run({ read: () => slow.promise, apply: row => applied.push(row), fail: assert.fail }, true);
  coordinator.subscribe(() => refreshes++);
  const operation = coordinator.write(() => { calls++; return write.promise; });
  coordinator.refresh(); slow.resolve("pre-write"); await read; assert.deepEqual(applied, []); assert.equal(refreshes, 0);
  write.reject(new Error("connection lost after submission")); await assert.rejects(operation, /connection lost/); await flush();
  assert.equal(calls, 1); assert.equal(refreshes, 1); assert.equal(coordinator.blocked(), false);
});

test("failed background reads preserve last-good rows and report the error", async () => {
  const coordinator = createRefreshCoordinator(); const scope = createReadScope(coordinator); let rows = ["last good"]; const errors = [];
  await scope.run({ read: async () => { throw new Error("offline"); }, apply: value => { rows = value; }, fail: error => errors.push(error.message) }, true);
  assert.deepEqual(rows, ["last good"]); assert.deepEqual(errors, ["offline"]);
});

test("a write invalidating the initial read reconciles canonically after settlement", async () => {
  const coordinator = createRefreshCoordinator(); const scope = createReadScope(coordinator);
  const initial = deferred(); const write = deferred(); const applied = []; const loading = [];
  let reads = 0;
  const options = { read: () => ++reads === 1 ? initial.promise : Promise.resolve("committed"), apply: value => applied.push(value), fail: assert.fail, loading: value => loading.push(value) };
  const unsubscribe = coordinator.subscribe(() => { void scope.run(options, true); });
  const reading = scope.run(options);
  const writing = coordinator.write(() => write.promise);
  write.resolve(); await writing; await flush();
  assert.equal(reads, 1, "reconciliation coalesces behind initial read");
  initial.resolve("before write"); await reading; await flush();
  assert.deepEqual(applied, ["committed"]); assert.deepEqual(loading, [true, false]);
  unsubscribe();
});
