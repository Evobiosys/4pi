// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Every user message line carrying a #hashtag is also written to today's Tana day node (workspace id in env TANA_WORKSPACE_ID). Zero model tokens: input hook only.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mcpCall, extractText } from "./tana-extension.ts";
import { hashtagLines, toTanaPaste } from "./hashtag_tana.ts";


export default function (pi: ExtensionAPI) {
  pi.on("input", async (e: any, ctx: any) => {
    if (e?.source === "extension") return undefined;
    const lines = hashtagLines(String(e?.text ?? ""));
    if (!lines.length) return undefined;
    void (async () => {
      try {
        const workspaceId = process.env.TANA_WORKSPACE_ID;
        if (!workspaceId) throw new Error("TANA_WORKSPACE_ID is not set (id of your Tana workspace holding the daily notes)");
        const today = /"nodeId"\s*:\s*"([^"]+)"/.exec(extractText(await mcpCall("get_or_create_calendar_node", { workspaceId, granularity: "day" })))?.[1];
        if (!today) throw new Error("no day node");
        await mcpCall("import_tana_paste", { parentNodeId: today, content: toTanaPaste(lines) });
        ctx?.ui?.notify?.(`Tana: ${lines.length} #line${lines.length > 1 ? "s" : ""} written`, "info");
      } catch (err) { ctx?.ui?.notify?.(`Tana write failed: ${err instanceof Error ? err.message : err}`, "warning"); }
    })();
    return undefined;
  });
}
