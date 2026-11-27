// SPDX-License-Identifier: MIT AND LicenseRef-AMPL-1.0
// Derived from pi (github.com/earendil-works/pi) examples/extensions/gondolin, MIT, (c) Earendil Inc. Modifications (c) Jakob Possert-Bienzle.
/**
 * Gondolin-backed `sandbox_bash` for jailed (non-EU host) models.
 * Runs shell commands in a local micro-VM. Only the model's sandbox session folder is mounted
 * (at /workspace, write-through); all HTTP egress is denied. tier_models.ts publishes the folder
 * in globalThis.__sandboxJail and adds "sandbox_bash" to the sandbox tool set.
 * Requires QEMU (brew install qemu). Fails closed: no VM, no shell.
 */
import { mkdirSync } from "node:fs";
import { createHttpHooks, RealFSProvider, VM } from "@earendil-works/gondolin";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const GUEST_WORKSPACE = "/workspace";
const MAX_OUT = 50_000;
const DEFAULT_TIMEOUT_S = 120;

const jailDir = (): string | undefined => (globalThis as { __sandboxJail?: { dir: string } }).__sandboxJail?.dir;

export default function (pi: ExtensionAPI) {
  let vm: VM | undefined;
  let vmDir: string | undefined;
  let starting: Promise<VM> | undefined;

  async function closeVm() {
    const v = vm;
    vm = undefined;
    vmDir = undefined;
    starting = undefined;
    if (v) await v.close().catch(() => undefined);
  }

  async function ensureVm(dir: string): Promise<VM> {
    if (vm && vmDir !== dir) await closeVm();
    if (vm) return vm;
    if (!starting) {
      mkdirSync(dir, { recursive: true });
      const { httpHooks, env } = createHttpHooks({ allowedHosts: [] });
      starting = VM.create({
        sessionLabel: "pi sandbox_bash",
        httpHooks,
        env,
        vfs: { mounts: { [GUEST_WORKSPACE]: new RealFSProvider(dir) } },
      })
        .then((created) => {
          vm = created;
          vmDir = dir;
          return created;
        })
        .finally(() => {
          starting = undefined;
        });
    }
    return starting;
  }

  pi.on("session_shutdown", async () => {
    await closeVm();
  });

  pi.registerTool({
    name: "sandbox_bash",
    label: "Sandbox bash",
    defaultActive: false,
    description:
      "Run a shell command inside an isolated micro-VM (Alpine Linux). Your sandbox session folder is mounted at /workspace (writes persist there); the rest of the VM is throwaway. No network access. Output is truncated.",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command (run via /bin/sh -lc in /workspace)" }),
      timeout: Type.Optional(Type.Number({ description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_S})` })),
    }),
    async execute(_id, params, signal) {
      const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined, isError: true });
      const dir = jailDir();
      if (!dir) return fail("sandbox_bash is only available while a sandboxed model is active.");
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      const timeoutS = params.timeout && params.timeout > 0 ? params.timeout : DEFAULT_TIMEOUT_S;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutS * 1000);
      try {
        const active = await ensureVm(dir);
        const res = await active.exec(["/bin/sh", "-lc", params.command], { cwd: GUEST_WORKSPACE, signal: controller.signal });
        let out = `${res.stdout}${res.stderr ? `\n[stderr]\n${res.stderr}` : ""}`;
        if (out.length > MAX_OUT) out = `${out.slice(0, MAX_OUT)}\n[truncated]`;
        return { content: [{ type: "text" as const, text: `${out}\n[exit ${res.exitCode}]` }], details: undefined, isError: res.exitCode !== 0 };
      } catch (e) {
        return fail(timedOut ? `timeout after ${timeoutS}s` : `sandbox_bash failed: ${String(e)}`);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    },
  });
}
