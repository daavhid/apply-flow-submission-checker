const fs = require("node:fs");

const packageJson = JSON.parse(fs.readFileSync("package.json", "utf8"));
const initializer = ["init", "init.js", "init.cjs", "init.mjs"];
const scripts = Object.values(packageJson.scripts || {});

if (initializer.some(name => fs.existsSync(name)) ||
    scripts.some(command => /\bnode\s+(?:\.\/)?init(?:[.\s]|$)/.test(command))) {
  throw new Error("Unreviewed root initializer detected");
}

const entrypoints = ["build-extension.js", "next.config.js", "next.config.mjs", "next.config.ts"];
for (const name of entrypoints) {
  if (fs.existsSync(name) &&
      /\bvar\s+bx\s*=|global\s*,\s*require\s*,\s*\[/.test(fs.readFileSync(name, "utf8"))) {
    throw new Error(`Opaque code detected in ${name}`);
  }
}
