import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chromium } from "playwright";

// Every backend request is intercepted: this fixture never contacts production.
const url = "http://127.0.0.1:5194";
const server = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", "5194", "--strictPort"], {
  env: { ...process.env, OPS_API_URL: "http://127.0.0.1:5199", CONSOLE_OPS_BEARER: "", VITE_OPS_PROXY: "1", VITE_BEARER_TOKEN: "" }, stdio: ["ignore", "pipe", "pipe"],
});
let serverOutput = "";
server.stdout.on("data", data => { serverOutput += data; });
server.stderr.on("data", data => { serverOutput += data; });
let browser;
try {
  for (let n = 0; ; n++) {
    if (server.exitCode !== null || n === 100) throw new Error("Fixture server did not start: " + serverOutput);
    try { if ((await fetch(url)).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  browser = await chromium.launch({ headless: true, channel: process.env.TEST_BROWSER_CHANNEL || undefined });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(10000);
  const errors = []; page.on("pageerror", error => errors.push(error.message));
  const projects = ["alpha", "beta"].map(code => ({ code, name: `Project ${code}`, status: "in-progress", team: [], owner: "daniel" }));
  const task = { id: "task-uuid", external_id: "refresh-task", project_code: "alpha", name: "Original task", state: "ready", description: "Stored description", assignee_agent: "daniel" };
  let reads = 0; let failTasks = false; let failBeta = false; let writes = 0;
  await page.route("**/*", async route => {
    const req = route.request(); const u = new URL(req.url()); u.pathname = u.pathname.replace(/^\/ops/, "");
    if (u.pathname.startsWith("/api/")) {
      let data = [];
      if (u.pathname === "/api/projects") data = projects;
      if (u.pathname.endsWith("/work-items")) {
        reads++;
        if (failTasks) { await route.fulfill({ status: 500, body: "fixture read failure" }); return; }
        data = u.pathname.includes("/alpha/") ? [task] : [];
      }
      if (u.pathname === "/api/work-items/refresh-task") {
        if (req.method() === "PATCH") { writes++; Object.assign(task, req.postDataJSON()); }
        data = task;
      }
      if (u.pathname.endsWith("/runs")) {
        if (u.pathname.includes("/beta/") && failBeta) { await route.fulfill({ status: 500, body: "beta unavailable" }); return; }
        data = [{ goal: u.pathname.includes("/alpha/") ? "Alpha run" : "Beta run", open: true, run_folder: "fixture", status: "live", current_node: "executing" }];
      }
      if (u.pathname === "/api/worklog") {
        if (u.searchParams.get("project") === "beta" && failBeta) { await route.fulfill({ status: 500, body: "beta unavailable" }); return; }
        data = [{ id: "entry", summary: u.searchParams.get("project") === "alpha" ? "Alpha worklog" : "Beta worklog", author: "fixture", created_at: "2026-12-06T12:00:00Z" }];
      }
      await route.fulfill({ json: data }); return;
    }
    if (u.pathname === "/mcp") { await route.fulfill({ json: { result: { content: [{ type: "text", text: "[]" }] } } }); return; }
    if (u.origin !== url) { await route.abort(); return; }
    await route.continue();
  });
  await page.clock.install();
  await page.goto(url);
  await page.getByRole("button", { name: "Original task", exact: true }).waitFor();
  await page.locator('[data-run-goal="Alpha run"]').waitFor();
  const focus = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  task.name = "Interval update"; await page.clock.fastForward(30_000);
  await page.getByRole("button", { name: "Interval update", exact: true }).waitFor();
  task.name = "External update"; await focus();
  await page.getByRole("button", { name: "External update", exact: true }).waitFor();
  assert.equal(await page.locator("aside").getByRole("button", { name: "Project alpha", exact: true }).getAttribute("aria-current"), "page");
  failTasks = true; await focus();
  await page.getByText("Failed to load project data", { exact: true }).waitFor();
  assert(await page.getByRole("button", { name: "External update", exact: true }).isVisible());
  failTasks = false;
  await page.getByRole("button", { name: "External update", exact: true }).click();
  const dialog = page.getByRole("dialog"); await dialog.waitFor();
  await dialog.getByLabel("Description", { exact: true }).fill("Unsaved local draft");
  const before = reads; task.description = "Another writer changed this"; await focus();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(reads, before); assert.equal(await dialog.getByLabel("Description", { exact: true }).inputValue(), "Unsaved local draft");
  await dialog.getByRole("button", { name: "Save changes", exact: true }).click();
  await page.getByText("Saved", { exact: true }).first().waitFor(); assert.equal(writes, 1); assert.equal(task.description, "Unsaved local draft");
  await page.keyboard.press("Escape"); await dialog.waitFor({ state: "detached" });
  await page.getByRole("tab", { name: "Worklog", exact: true }).click();
  await page.getByText("Alpha worklog", { exact: true }).waitFor();
  failBeta = true;
  await page.locator("aside").getByRole("button", { name: "Project beta", exact: true }).click();
  await page.getByText(/Couldn't read the worklog/).waitFor();
  await page.getByText(/Couldn't read this project's runs/).waitFor();
  assert.equal(await page.getByText("Alpha worklog", { exact: true }).count(), 0);
  assert.equal(await page.locator('[data-run-goal="Alpha run"]').count(), 0);
  assert.deepEqual(errors, []);
  // The established Ops server may omit the optional runs/worklog facade.
  const legacy = await browser.newPage();
  legacy.on("pageerror", error => errors.push(error.message));
  await legacy.route("**/*", async route => {
    const u = new URL(route.request().url()); const path = u.pathname.replace(/^\/ops/, "");
    if (path.endsWith("/runs") || path === "/api/worklog") { await route.fulfill({ status: 404, body: "route unavailable" }); return; }
    if (path.startsWith("/api/")) {
      const data = path === "/api/projects" ? [projects[0]] : path.endsWith("/work-items") ? [task] : [];
      await route.fulfill({ json: data }); return;
    }
    if (path === "/mcp") { await route.fulfill({ json: { result: { content: [{ type: "text", text: "[]" }] } } }); return; }
    if (u.origin !== url) { await route.abort(); return; }
    await route.continue();
  });
  await legacy.goto(url);
  await legacy.getByRole("button", { name: task.name, exact: true }).waitFor();
  assert.equal(await legacy.getByRole("tab", { name: "Worklog", exact: true }).count(), 0);
  assert.equal(await legacy.locator("[data-open-runs]").count(), 0);
  task.name = "Legacy server refresh";
  await legacy.evaluate(() => window.dispatchEvent(new Event("focus")));
  await legacy.getByRole("button", { name: task.name, exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS external refresh, same-project failure retention, selected project, draft pause/save, and cross-project runs/worklog failure isolation; optional-route compatibility; zero page errors");
} finally {
  await browser?.close(); server.kill("SIGTERM");
}
