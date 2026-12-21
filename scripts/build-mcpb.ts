/**
 * Build the Claude Desktop bundle: `npm run mcpb` -> build/xiq-se-mcp-<version>.mcpb
 *
 * The bundle is assembled in build/mcpb from an explicit list of files plus a
 * production-only install, so nothing else from the working tree (schema.idl,
 * tests, devDependencies) can end up in it.
 */
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/** Platforms whose native keyring binary goes into the bundle. */
const KEYRING_TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "win32-arm64-msvc",
  "win32-x64-msvc",
  "linux-arm64-gnu",
  "linux-x64-gnu",
];

const root = join(import.meta.dirname, "..");
const build = join(root, "build");
const stage = join(build, "mcpb");

function run(command: string, args: string[], cwd = root): string {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    shell: process.platform === "win32",
  });
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/**
 * `npm ci` installs only the binary for this machine, so fetch every target
 * from the registry and check it against the hash in package-lock.json.
 */
function addKeyringBinaries(): void {
  const lock = readJson<{ packages: Record<string, { version: string; integrity: string }> }>(
    join(root, "package-lock.json"),
  );
  const temporary = mkdtempSync(join(tmpdir(), "xiq-se-mcpb-"));
  try {
    for (const target of KEYRING_TARGETS) {
      const name = `@napi-rs/keyring-${target}`;
      const locked = lock.packages[`node_modules/${name}`];
      if (!locked) throw new Error(`${name} is not in package-lock.json`);
      // npm 12 prints an object keyed by package name, older versions an array.
      const output = JSON.parse(
        run("npm", ["pack", `${name}@${locked.version}`, "--json"], temporary),
      ) as Record<string, { filename: string; integrity: string }>;
      const [packed] = Object.values(output);
      if (!packed || packed.integrity !== locked.integrity) {
        throw new Error(`${name}: downloaded package does not match package-lock.json`);
      }
      const folder = join(stage, "node_modules", name);
      rmSync(folder, { recursive: true, force: true });
      mkdirSync(folder, { recursive: true });
      // npm tarballs have everything under "package/".
      run("tar", ["-xzf", join(temporary, packed.filename), "-C", folder, "--strip-components=1"]);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

const { version } = readJson<{ version: string }>(join(root, "package.json"));

// A clean dist/, so files from deleted sources are not shipped.
rmSync(join(root, "dist"), { recursive: true, force: true });
run("npm", ["run", "build"]);

rmSync(build, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(root, "dist"), join(stage, "dist"), {
  recursive: true,
  filter: (source) => !source.endsWith(".map"),
});
for (const file of ["package.json", "package-lock.json", "LICENSE", "README.md"]) {
  cpSync(join(root, file), join(stage, file));
}
run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stage);
rmSync(join(stage, "package-lock.json"));
addKeyringBinaries();

const manifest = readJson<Record<string, unknown>>(join(root, "mcpb", "manifest.json"));
writeFileSync(join(stage, "manifest.json"), JSON.stringify({ ...manifest, version }, null, 2));

// Extreme's copyrighted schema must never be distributed.
const forbidden = readdirSync(stage, { recursive: true, encoding: "utf8" }).filter(
  (path) => basename(path) === "schema.idl",
);
if (forbidden.length > 0) throw new Error(`Refusing to pack: ${forbidden.join(", ")}`);

const output = join(build, `xiq-se-mcp-${version}.mcpb`);
// `mcpb pack` validates the manifest against the official schema first.
process.stdout.write(run(join(root, "node_modules", ".bin", "mcpb"), ["pack", stage, output]));
