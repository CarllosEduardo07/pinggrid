// Builds PingGrid and puts the two files to hand out in release/:
// the installer and the portable executable.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));

const build = spawnSync("npx tauri build", { cwd: root, stdio: "inherit", shell: true });
if (build.status !== 0) process.exit(build.status ?? 1);

// CARGO_TARGET_DIR lets a build run while PingGrid is open from target/release.
const built = join(process.env.CARGO_TARGET_DIR || join(root, "src-tauri", "target"), "release");
const out = join(root, "release");
mkdirSync(out, { recursive: true });
const files = [
  [join(built, "bundle", "nsis", `PingGrid_${version}_x64-setup.exe`), `PingGrid_${version}_x64-setup.exe`],
  [join(built, "pinggrid.exe"), "PingGrid-portatil.exe"],
];
for (const [from, name] of files) {
  copyFileSync(from, join(out, name));
  console.log(`release/${name}  ${(statSync(from).size / 1024 / 1024).toFixed(1)} MB`);
}
