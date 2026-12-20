import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceViewData } from "../shared/workspace-types.js";

const root = mkdtempSync(join(tmpdir(), "mmcl-ws-"));
after(() => rmSync(root, { recursive: true, force: true }));
// Point the env source at a missing file so a developer's real .local view can't leak into assertions about env order.
const { loadWorkspaceView, fallbackWorkspaceView } = await import("../server/workspace-demo.js");
const { app } = await import("../server/app.js");

test("fallback fixture has a Chief of Staff and two generic projects with consistent KPIs", () => {
  const v = fallbackWorkspaceView();
  assert.deepEqual(v.projects.map((p) => p.id), ["coordinator-demo", "engine-demo"]);
  assert.equal(v.chief_of_staff.combined_kpis.projects_active, 2);
  assert.equal(v.chief_of_staff.combined_kpis.raw_wakes_total, v.projects.reduce((a, p) => a + p.kpis.raw_wakes, 0));
  for (const p of v.projects) {
    assert.equal(p.kpis.raw_wakes, p.episodes.length);
    assert.ok(p.episodes.some((e) => e.is_escalation && e.escalation_reason));
    assert.ok(p.scoped_topics.every((t) => t.episode_ids.every((id) => p.episodes.some((e) => e.episode === id))));
  }
});

test("loadWorkspaceView: customPath wins, then MMCL_WORKSPACE_VIEW; invalid files fall through", () => {
  const custom = fallbackWorkspaceView();
  custom.source = "custom-test";
  const customFile = join(root, "custom.json");
  writeFileSync(customFile, JSON.stringify(custom));
  const envFile = join(root, "env.json");
  writeFileSync(envFile, JSON.stringify({ ...custom, source: "env-test" }));
  const bad = join(root, "bad.json");
  writeFileSync(bad, "{not json");

  const prev = process.env.MMCL_WORKSPACE_VIEW;
  try {
    process.env.MMCL_WORKSPACE_VIEW = envFile;
    assert.equal(loadWorkspaceView(customFile).source, "custom-test");
    assert.equal(loadWorkspaceView().source, "env-test");
    assert.equal(loadWorkspaceView(bad).source, "env-test"); // malformed custom -> next source
    writeFileSync(envFile, JSON.stringify({ nope: true })); // wrong shape -> skipped
    assert.notEqual(loadWorkspaceView(join(root, "missing.json")).source, "env-test");
  } finally {
    if (prev === undefined) delete process.env.MMCL_WORKSPACE_VIEW;
    else process.env.MMCL_WORKSPACE_VIEW = prev;
  }
});

test("GET /api/workspace-demo returns a workspace view", async () => {
  const prev = process.env.MMCL_WORKSPACE_VIEW;
  const f = join(root, "api.json");
  writeFileSync(f, JSON.stringify({ ...fallbackWorkspaceView(), source: "api-test" }));
  process.env.MMCL_WORKSPACE_VIEW = f;
  try {
    const res = await app.request("/api/workspace-demo");
    assert.equal(res.status, 200);
    const body = (await res.json()) as WorkspaceViewData;
    assert.equal(body.source, "api-test");
    assert.ok(body.chief_of_staff.project_cards.length > 0);
    assert.ok(Array.isArray(body.projects));
  } finally {
    if (prev === undefined) delete process.env.MMCL_WORKSPACE_VIEW;
    else process.env.MMCL_WORKSPACE_VIEW = prev;
  }
});
