// Cline-style checkpoints: every write/edit commits the touched file into a shadow git repo (GIT_DIR outside the project,
// work tree "/"), so restore returns files only and the chat stays. Zero model tokens; callers queue, never await on the turn path.
import { execFile } from "node:child_process"; import { createHash } from "node:crypto"; import { existsSync, mkdirSync, realpathSync } from "node:fs"; import { homedir } from "node:os"; import { join } from "node:path";
const SKIP = ["node_modules", "dist", "build", "target", "__pycache__", ".venv", ".cache", ".git", ".rollback-repo"]; // subset of dehydrate.sh EXCLUDES
export const skipped = (p: string) => p.split("/").some((s) => SKIP.includes(s));
export const repoFor = (cwd: string) => join(homedir(), ".pi", "state", "checkpoints", createHash("sha1").update(cwd).digest("hex").slice(0, 12));
const git = (repo: string, args: string[]) => new Promise<string>((res, rej) => execFile("git", ["-c", "user.name=pi", "-c", "user.email=pi@local", "-c", "core.quotepath=off", ...args],
  { cwd: "/", env: { ...process.env, GIT_DIR: repo, GIT_WORK_TREE: "/" }, maxBuffer: 1 << 24 }, (e, out, err) => e ? rej(new Error(err || String(e))) : res(out)));
const ready = new Set<string>();
const init = async (repo: string) => { if (!ready.has(repo)) { if (!existsSync(join(repo, "HEAD"))) { mkdirSync(repo, { recursive: true }); await git(repo, ["init", "-q"]); } ready.add(repo); } };
const commit = (repo: string, msg: string) => git(repo, ["commit", "-q", "--allow-empty", "--no-verify", "-m", msg]);
export async function snapshot(repo: string, file: string, sid: string, callId: string): Promise<void> {
  if (!existsSync(file)) return;
  file = realpathSync(file); if (skipped(file)) return; // git refuses paths beyond a symlink
  await init(repo); await git(repo, ["add", "-f", "--", file]); await commit(repo, `${sid} ${callId} ${file}`);
}
export type Entry = { n: number; sha: string; time: number; label: string };
export async function list(repo: string): Promise<Entry[]> {
  if (!existsSync(join(repo, "HEAD"))) return [];
  const out = (await git(repo, ["log", "--reverse", "--format=%h%x09%ct%x09%s"])).trim(); if (!out) return [];
  return out.split("\n").map((l, i) => { const [sha, t, ...m] = l.split("\t"); return { n: i + 1, sha, time: +t, label: m.join("\t") }; });
}
export async function restore(repo: string, n: number): Promise<{ files: number }> {
  const e = (await list(repo)).find((x) => x.n === n); if (!e) throw new Error(`no checkpoint ${n}`);
  const files = (await git(repo, ["ls-tree", "-r", "--name-only", "-z", e.sha])).split("\0").filter(Boolean).map((p) => "/" + p);
  await git(repo, ["add", "-f", "--", ...files.filter(existsSync)]); await commit(repo, `pre-restore ${n}`); // undo-safe
  await git(repo, ["restore", `--source=${e.sha}`, "--staged", "--worktree", "--", ...files]); await commit(repo, `restore ${n}`);
  return { files: files.length };
}
