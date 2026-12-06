import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Resolve the actual checkout revision so fork builds never impersonate upstream. */
export function serverVersion(): string {
  const root = resolve(dirname(process.argv[1]), "..");
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const base = version.split("+")[0];
  const revisionFile = join(root, "rootfs-revision.txt");
  const installedRevision = existsSync(revisionFile) ? readFileSync(revisionFile, "utf8").trim() : "";
  if (/^[a-f0-9]{7,40}$/.test(installedRevision)) return `${base}+local.${installedRevision}`;
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (realpathSync(git("rev-parse", "--show-toplevel")) !== realpathSync(root)) throw new Error("Not a source checkout");
    const sha = git("rev-parse", "--short=12", "HEAD");
    const dirty = git("status", "--porcelain", "--untracked-files=normal") !== "";
    return `${base}+local.${sha}${dirty ? ".dirty" : ""}`;
  } catch {
    return `${base}+local.archive`;
  }
}
