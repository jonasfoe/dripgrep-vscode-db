const esbuild = require("esbuild");

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");

/** @type {import('esbuild').BuildOptions} */
const extensionBuild = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode", "pg-native"],
  sourcemap: !production,
  minify: production,
};

async function main() {
  if (watch) {
    const extCtx = await esbuild.context(extensionBuild);
    await extCtx.watch();
    console.log("Watching for changes...");
  } else {
    await esbuild.build(extensionBuild);
    console.log("Build complete.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
