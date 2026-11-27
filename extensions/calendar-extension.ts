// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Local calendar extension for Pi.
// Reads an already-running local calendar API (read-only: GET /api/calendars, GET /api/events...).
// Point it at the server with env CALENDAR_API_URL (default http://127.0.0.1:5174) and start that server first.

const CALENDAR_API_URL = process.env.CALENDAR_API_URL ?? "http://127.0.0.1:5174";

function piResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

async function apiGet(path: string, signal?: AbortSignal) {
  let res: Response;
  try {
    res = await fetch(`${CALENDAR_API_URL}${path}`, { signal });
  } catch {
    throw new Error(
      `Calendar API not reachable at ${CALENDAR_API_URL}. Start your local calendar server ` +
        `or set CALENDAR_API_URL.`
    );
  }
  if (!res.ok) {
    throw new Error(`Calendar API ${path} returned HTTP ${res.status}`);
  }
  return res.json();
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "calendar_list_calendars",
    label: "Calendar: List Calendars",
    description:
      "List the locally synced calendars (name, id, color). Run this first if you need calendarId values.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
      const calendars = await apiGet("/api/calendars", signal);
      return piResult(JSON.stringify(calendars, null, 2));
    },
  });

  pi.registerTool({
    name: "calendar_get_events",
    label: "Calendar: Get Events for Month",
    description:
      "Get all calendar events for a given month, across all synced calendars. Data is fully local (locally synced), so this is instant regardless of which month.",
    parameters: Type.Object({
      month: Type.String({
        description: "Month to fetch, format YYYY-MM (e.g. 2026-09)",
        pattern: "^\\d{4}-\\d{2}$",
      }),
    }),
    async execute(_id, params, signal) {
      const data = await apiGet(`/api/events?month=${params.month}`, signal);
      return piResult(JSON.stringify(data, null, 2));
    },
  });
}
