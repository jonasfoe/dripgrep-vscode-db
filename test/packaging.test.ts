import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("required runtime assets exist and repo-only assets are excluded by .vscodeignore", () => {
  const expectedAssets = [
    "images/icon.png",
    "images/screenshot-dripdb.png",
    "images/walkthrough-poster.png",
  ];
  for (const relPath of expectedAssets) {
    assert.equal(
      fs.existsSync(path.join(rootDir, relPath)),
      true,
      `Expected asset ${relPath} to exist on disk`
    );
  }

  const rules = new Set(
    fs
      .readFileSync(path.join(rootDir, ".vscodeignore"), "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
  );

  for (const forbidden of ["media/**", "media/*", "media/", "media", "images/icon.png"]) {
    assert.equal(
      rules.has(forbidden),
      false,
      `.vscodeignore must not exclude runtime assets via "${forbidden}"`
    );
  }

  assert.equal(
    rules.has("vitest.config.mts"),
    true,
    ".vscodeignore should exclude vitest.config.mts from VSIX builds"
  );
  assert.equal(
    rules.has("coverage/**"),
    true,
    ".vscodeignore should exclude coverage/** from VSIX builds"
  );
  assert.equal(
    rules.has("assets/**"),
    true,
    ".vscodeignore should exclude assets/** from VSIX builds"
  );
  assert.equal(
    rules.has("**/*.mp4"),
    true,
    ".vscodeignore should exclude **/*.mp4 from VSIX builds"
  );

  const pkg = JSON.parse(
    fs.readFileSync(path.join(rootDir, "package.json"), "utf8")
  );
  assert.equal(pkg.capabilities?.agentsWindow?.supported, true);
});
