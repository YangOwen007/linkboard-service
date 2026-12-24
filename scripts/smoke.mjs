import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createApp } from "../dist/src/app.js";
import { PrismaClient } from "@prisma/client";

// Run against a disposable database: create our own records and remove only those.
if (process.env.ALLOW_INTEGRATION_WRITES !== "true") throw new Error("Set ALLOW_INTEGRATION_WRITES=true only for a disposable test database");
const prisma = new PrismaClient();
const suffix = `${Date.now()}`;
const app = createApp();
const key = app.dependencies.env.ADMIN_API_KEY;
let profileId;
try {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const base = `http://127.0.0.1:${address.port}`;
  const request = async (path, method = "GET", body, authenticated = true) => fetch(base + path, {
    method, headers: { ...(authenticated ? { "x-api-key": key } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  assert.equal((await request("/ready")).status, 200);
  assert.equal((await request("/admin/profiles", "GET", undefined, false)).status, 401);
  const profile = { handle: `smoke-${suffix}`, displayName: "Integration test" };
  const created = await request("/admin/profiles", "POST", profile);
  assert.equal(created.status, 201);
  profileId = (await created.json()).id;
  assert.equal((await request("/admin/profiles", "POST", profile)).status, 409);
  const slug = `smoke-${suffix}`;
  const link = await request("/admin/links", "POST", { profileId, slug, title: "Test", url: "https://example.com", position: 1 });
  assert.equal(link.status, 201);
  const linkId = (await link.json()).id;
  const publicProfile = () => request(`/profiles/${profile.handle}`, "GET", undefined, false);
  assert.equal((await (await publicProfile()).json()).links[0].slug, slug);

  // Simulate a client retrying before the first response arrives.
  const click = (target, eventKey) => fetch(base + `/links/${target}/click`, {
    method: "POST", headers: eventKey ? { "idempotency-key": eventKey } : {}
  });
  const analytics = `/admin/links/${slug}/analytics`;
  const total = async () => (await (await request(analytics)).json()).totalClicks;
  const eventKey = randomUUID();
  const retries = await Promise.all(Array.from({ length: 12 }, () => click(slug, eventKey)));
  for (const response of retries) assert.equal(response.status, 202);
  assert.equal(await total(), 1);
  console.log("12 concurrent submissions with one key produced 1 event.");
  await click(slug, randomUUID());
  await click(slug);
  await click(slug);
  assert.equal(await total(), 4);

  // A second link isolates deterministic fixtures from the real clock.
  const other = await prisma.link.create({
    data: { profileId, slug: slug + "-daily", title: "Daily", url: "https://example.org", position: 2 }
  });
  await click(other.slug, eventKey);
  assert.equal(await prisma.clickEvent.count({ where: { linkId: other.id } }), 1);
  const times = ["2024-02-28T00:00:00Z", "2024-02-28T23:59:59.999Z", "2024-03-01T00:00:00Z", "2024-03-02T00:00:00Z"];
  await prisma.clickEvent.createMany({
    data: times.map(time => ({ linkId: other.id, clickedAt: new Date(time) }))
  });
  const report = await request(`/admin/links/${other.slug}/analytics/daily?start=2024-02-28&end=2024-03-02`);
  assert.deepEqual(await report.json(), { slug: other.slug, days: [
    { date: "2024-02-28", clicks: 2 },
    { date: "2024-02-29", clicks: 0 },
    { date: "2024-03-01", clicks: 1 }
  ] });
  console.log("Daily UTC totals passed including leap day and the exclusive end boundary.");
  assert.equal((await request(`/admin/links/${linkId}`, "PATCH", { isActive: false })).status, 200);
  assert.equal((await request(`/links/${slug}/click`, "POST", undefined, false)).status, 404);
  assert.ok(!(await (await publicProfile()).json()).links.some(item => item.slug === slug));
  assert.equal(await total(), 4);
  assert.equal((await request("/admin/links/missing", "PATCH", { title: "Missing" })).status, 404);
  console.log("Database smoke passed: readiness, auth, create, duplicate, read, click, analytics, deactivate, missing update.");
} finally {
  try {
    if (profileId) await prisma.profile.delete({ where: { id: profileId } });
  } finally {
    // Release connections even if cleanup fails so CI cannot hang on open handles.
    await Promise.all([app.close(), prisma.$disconnect()]);
  }
}

// Verify the actual compiled entry point starts and drains on SIGTERM (Linux CI).
if (process.platform !== "win32") {
  const child = spawn(process.execPath, ["dist/src/server.js"], { env: { ...process.env, PORT: "3199" }, stdio: "ignore" });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      try { ready = (await fetch("http://127.0.0.1:3199/ready")).ok; } catch {}
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(ready, "compiled server did not start");
    const exit = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 30000);
    try { assert.equal(await exit, 0); } finally { clearTimeout(timeout); }
    console.log("Compiled entry point and graceful SIGTERM passed.");
  } finally { if (child.exitCode === null) child.kill("SIGKILL"); }
}
