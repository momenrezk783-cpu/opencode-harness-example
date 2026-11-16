import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

function loadTsModule(relPath, replacements = []) {
  const fullPath = resolve(import.meta.dirname, "../..", relPath);
  const tsSource = readFileSync(fullPath, "utf8");
  let jsSource = stripTypeScriptTypes(tsSource, { mode: "transform" });
  for (const [pattern, replacement] of replacements) {
    jsSource = jsSource.replace(pattern, replacement);
  }
  const encoded = Buffer.from(jsSource, "utf8").toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

const adaptiveMod = await loadTsModule("src/adaptive-prompt.ts");
const adaptiveDataUrl = `data:text/javascript;base64,${Buffer.from(
  stripTypeScriptTypes(
    readFileSync(resolve(import.meta.dirname, "../../src/adaptive-prompt.ts"), "utf8"),
    { mode: "transform" }
  ),
  "utf8"
).toString("base64")}`;

const diagSource = stripTypeScriptTypes(
  readFileSync(resolve(import.meta.dirname, "../../src/diagnostics.ts"), "utf8"),
  { mode: "transform" }
).replace(/from\s+["']\.\/adaptive-prompt["']/g, `from "${adaptiveDataUrl}"`);
const diagDataUrl = `data:text/javascript;base64,${Buffer.from(diagSource, "utf8").toString("base64")}`;

const factoryMod = await loadTsModule("src/factory.ts", [
  [/from\s+["']\.\/adaptive-prompt["']/g, `from "${adaptiveDataUrl}"`],
  [/from\s+["']\.\/diagnostics["']/g, `from "${diagDataUrl}"`]
]);

const subagentsMod = await loadTsModule("src/subagents.ts", [
  [/from\s+["']\.\/adaptive-prompt["']/g, `from "${adaptiveDataUrl}"`],
  [/from\s+["']\.\/diagnostics["']/g, `from "${diagDataUrl}"`]
]);

function createMemoryStorage() {
  const map = new Map();
  return {
    async get(key) {
      return map.get(key);
    },
    async put(key, value) {
      map.set(key, structuredClone(value));
    }
  };
}

function createMemoryWorkspace() {
  const files = new Map();
  const dirs = new Set(["/workspace"]);
  return {
    files,
    fs: {
      async mkdir(path) {
        dirs.add(path);
      },
      async writeFile(path, content) {
        files.set(path, String(content));
      },
      async readFile(path) {
        if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
        return files.get(path);
      },
      async stat(path) {
        if (files.has(path)) {
          const content = files.get(path);
          return { isDirectory: false, isFile: true, size: content.length, mtime: Date.now() };
        }
        const prefix = path.endsWith("/") ? path : `${path}/`;
        const hasChild =
          dirs.has(path) ||
          Array.from(files.keys()).some((k) => k.startsWith(prefix));
        if (hasChild) {
          return { isDirectory: true, isFile: false, size: 0, mtime: Date.now() };
        }
        throw new Error(`ENOENT: ${path}`);
      },
      async readdir(path) {
        const prefix = path === "/" ? "/" : `${path.replace(/\/$/, "")}/`;
        const seen = new Map();
        for (const k of files.keys()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          const seg = rest.split("/")[0];
          if (!seg) continue;
          seen.set(seg, rest.includes("/"));
        }
        return Array.from(seen.entries()).map(([name, isDirectory]) => ({
          name,
          isDirectory
        }));
      }
    }
  };
}

test("MizanFactoryEngine seeds 3 projects, syncs /workspace/projects/*, and supports OTA versioning & rollback", async () => {
  const storage = createMemoryStorage();
  const workspace = createMemoryWorkspace();
  const engine = new factoryMod.MizanFactoryEngine(storage, workspace, {
    PROMOTION_SIGNING_KEY: "test-shared-promotion-signing-secret-2026"
  });

  const initial = await engine.getSnapshot();
  assert.equal(initial.projects.length, 3);
  assert.equal(initial.projects[0].slug, "alex-pilot-01");
  assert.equal(initial.projects[0].activeVersion, 1);

  // Verify /workspace/projects/alex-pilot-01/manifest.json was synced
  const manifestRaw = await workspace.fs.readFile(
    "/workspace/projects/alex-pilot-01/manifest.json"
  );
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.slug, "alex-pilot-01");
  assert.equal(manifest.activeVersion, 1);

  // Publish v2
  const afterPublish = await engine.publishVersion({
    slug: "alex-pilot-01",
    tenantCustomization: "الكشف العام بـ 400 جنيه وحجز المواعيد متاح يومياً.",
    notes: "Bump consultation fee to 400 EGP"
  });
  const alex = afterPublish.projects.find((p) => p.slug === "alex-pilot-01");
  assert.equal(alex.activeVersion, 2);
  assert.equal(alex.versions.length, 2);

  // Diff v1 -> v2
  const diff = await engine.diffVersions("alex-pilot-01", 1, 2);
  assert.ok(diff.unifiedDiff.includes("400"));

  // Rollback -1 -> v1
  const afterRollback = await engine.rollbackVersion("alex-pilot-01");
  const alexRolledBack = afterRollback.projects.find((p) => p.slug === "alex-pilot-01");
  assert.equal(alexRolledBack.activeVersion, 1);
  assert.equal(alexRolledBack.versions.length, 2);
});

test("MizanFactoryEngine scaffolds multi-project archetypes (worker_app, mcp_tool, web_app)", async () => {
  const storage = createMemoryStorage();
  const workspace = createMemoryWorkspace();
  const engine = new factoryMod.MizanFactoryEngine(storage, workspace);

  await engine.publishVersion({
    slug: "cairo-crm-worker",
    name: "Cairo CRM Webhook Worker",
    kind: "worker_app",
    notes: "Initial Worker App"
  });

  const code = await workspace.fs.readFile("/workspace/projects/cairo-crm-worker/index.ts");
  assert.ok(code.includes("cairo-crm-worker"));
});

test("MizanFactoryEngine simulates turns with Egyptian PII redaction, Arabic Output Guard, and A/B Version Arena", async () => {
  const storage = createMemoryStorage();
  const workspace = createMemoryWorkspace();
  const engine = new factoryMod.MizanFactoryEngine(storage, workspace);

  await engine.publishVersion({
    slug: "alex-pilot-01",
    tenantCustomization: "الكشف بـ 450 جنيه في فرع سموحة.",
    notes: "v2 pricing"
  });

  const trace = await engine.simulateTurn({
    slug: "alex-pilot-01",
    message: "أهلاً، رقمي 01012345678 والرقم القومي 29501011234567"
  });
  assert.equal(trace.piiRedactedCount, 2);
  assert.ok(trace.scrubbedInput.includes("[رقم موبايل]"));
  assert.ok(trace.scrubbedInput.includes("[رقم قومي]"));
  assert.ok(!trace.scrubbedInput.includes("01012345678"));

  const ab = await engine.compareVersionsAB({
    slug: "alex-pilot-01",
    message: "بكام الكشف في العيادة؟",
    versionA: 1,
    versionB: 2
  });
  assert.equal(ab.versionA.configVersion, 1);
  assert.equal(ab.versionB.configVersion, 2);
  assert.ok(ab.versionA.reply.includes("350"));
  assert.ok(ab.versionB.reply.includes("450"));
});

test("MizanFactoryEngine passes all 5 CI/CD Release Gates and exports a bundle compatible with mizan-voice-gateway", async () => {
  const storage = createMemoryStorage();
  const workspace = createMemoryWorkspace();
  const sharedSecret = "mizan-super-secret-promotion-signing-key-2026";
  const engine = new factoryMod.MizanFactoryEngine(storage, workspace, {
    PROMOTION_SIGNING_KEY: sharedSecret
  });

  const gateReport = await engine.runGates("alex-pilot-01");
  assert.equal(gateReport.allPassed, true);
  assert.equal(gateReport.checks.length, 5);

  const bundle = await engine.exportSignedBundle("alex-pilot-01", 1);
  assert.equal(bundle.payload.schemaVersion, 1);
  assert.equal(bundle.payload.tenantSlug, "alex-pilot-01");
  assert.equal(bundle.signature.length, 64);

  // Verify subagent definitions include factory_architect and red_team_evaluator
  assert.ok(subagentsMod.SUBAGENT_DEFINITIONS.factory_architect);
  assert.ok(subagentsMod.SUBAGENT_DEFINITIONS.red_team_evaluator);
});
