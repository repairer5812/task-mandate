import { mkdir, readFile } from "node:fs/promises";
import * as esbuild from "esbuild";

const tsExtension = {
  name: "ts-js-extension",
  setup(build) {
    build.onResolve({ filter: /\.js$/ }, async (args) => {
      if (args.pluginData?.fromTsExtension) return null;
      if (!args.importer || !args.path.startsWith(".")) return null;
      const swapped = `${args.path.slice(0, -3)}.ts`;
      const resolved = await build.resolve(swapped, { importer: args.importer, resolveDir: args.resolveDir, kind: args.kind, pluginData: { fromTsExtension: true } });
      if (resolved.errors.length > 0 || !resolved.path) return null;
      return { path: resolved.path };
    });
  },
};

// The pages send a Content-Security-Policy without unsafe-eval. cbor-x, reached through @sd-jwt/sd-jwt-vc, probes
// `new Function` at import and the browser reports the probe as a violation. cbor-x ships a build without it.
const cborNoEval = {
  name: "cbor-x-no-eval",
  setup(build) {
    build.onResolve({ filter: /^cbor-x\/(decode|encode)$/ }, (args) => build.resolve("cbor-x/index-no-eval", { importer: args.importer, resolveDir: args.resolveDir, kind: args.kind }));
  },
};

// zod, reached the same way, probes `new Function` when the first object schema is built, unless its shared
// config says jitless. The banner runs before any bundled module, so the probe never runs.
const zodJitless = "(globalThis.__zod_globalConfig ??= {}).jitless = true;";

const outfile = "public/js/task-mandate.js";
await mkdir("public/js", { recursive: true });
await esbuild.build({ entryPoints: ["src/browser.ts"], outfile, bundle: true, format: "esm", platform: "browser", target: "es2022", plugins: [tsExtension, cborNoEval], banner: { js: zodJitless }, minify: true, legalComments: "eof", logLevel: "info" });
if (/\bnew Function\(|\beval\(/.test(await readFile(outfile, "utf8"))) throw new Error(`${outfile} still evaluates strings, which the page policy blocks`);
