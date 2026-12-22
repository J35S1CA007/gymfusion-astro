import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const localPreviewHosts = ["localhost", "127.0.0.1", "eoi.localhost"];

async function resolveEndpoint(file, { hostname, protocol = "https:", override = "" }) {
  const source = await readFile(path.join(appRoot, "public", file), "utf8");
  const start = source.indexOf("const isProductionEoiHost =");
  const end = source.indexOf("const isLocalTurnstileHost", start);
  assert.notEqual(start, -1, `${file} must define the production endpoint policy`);
  assert.notEqual(end, -1, `${file} must keep endpoint policy before the Turnstile helpers`);
  const policy = source.slice(start, end);
  return new Function("window", "LOCAL_PREVIEW_HOSTS", `${policy}; return part1SubmitEndpoint;`)(
    { EOI_PART1_SUBMIT_URL: override, location: { hostname, protocol } },
    localPreviewHosts,
  );
}

for (const file of ["desktop.js", "mobile.js"]) {
  test(`${file} cannot bypass the production tester handoff`, async () => {
    for (const hostname of ["eoi.gymfusion.com.au", "gymfusion-public-eoi.jess-forte-98.workers.dev"]) {
      assert.equal(await resolveEndpoint(file, { hostname, override: "https://www.gymfusion.com.au/_functions/eoi_part1_submit" }), "/api/tester/part1-submit");
    }
  });

  test(`${file} preserves local preview and non-production endpoint overrides`, async () => {
    assert.equal(await resolveEndpoint(file, { hostname: "localhost" }), "/api/preview/eoi-part1-submit");
    assert.equal(await resolveEndpoint(file, { hostname: "preview.example.test", override: "/test-submit" }), "/test-submit");
    assert.equal(await resolveEndpoint(file, { hostname: "unknown.example.test" }), "https://www.gymfusion.com.au/_functions/eoi_part1_submit");
    assert.equal(await resolveEndpoint(file, { hostname: "file-host", protocol: "file:" }), "");
  });
}
