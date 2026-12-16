import type { Json, Kit } from "../src/types.ts";

export type Entries = { [id: string]: Json };
export type Edit = { id: string; set: Json };
export type Change = { id: string; before: Json; after: Json };

export const notes: Kit<Entries, Edit, Change[], { entries: Entries }> = {
  version: "notes-v1",
  checkpoint: (entries) => ({ entries: structuredClone(entries) }),
  restore: ({ entries }) => structuredClone(entries),
  apply(entries, edits) {
    if (!edits.length || !edits.every((e) => e && typeof e.id === "string"))
      return { ok: false, code: "InvalidEdit", message: "Expected ids" };
    const state = structuredClone(entries);
    const changes: Change[] = [];
    const previous: Edit[] = [];
    for (const { id, set } of edits) {
      const before = Object.hasOwn(state, id) ? state[id] : null;
      if (set === null) delete state[id];
      else state[id] = set;
      changes.push({ id, before, after: set });
      previous.unshift({ id, set: before });
    }
    return { ok: true, value: { state, changes, previous } };
  },
  describe: (entries) => ({ ids: Object.keys(entries).sort() }),
  trace: (entries, query) => {
    const id = (query as { id?: unknown } | null)?.id;
    return typeof id === "string" && Object.hasOwn(entries, id) ? entries[id] : null;
  },
  verifyIntegrity: (entries) => ({ valid: true, entries: Object.keys(entries).length }),
};

export const unsafeStrings = [
  "https://zoom.us/j/81234567890",
  "https://meet.google.com/abc-defg-hij",
  "http://example.com/a?b=c",
  "/cc the team",
  "/",
  "calendar/2027/standup.ics",
  "data:text/calendar;base64,QkVHSU46VkNBTEVOREFS",
  "file:///Users/someone/Calendar.ics",
  "FILE:relative.ics",
  "~/Documents/agenda.pdf",
  "./notes.txt",
  "../shared/notes.txt",
  "C:\\Users\\someone\\invite.ics",
  "d:/exports/week.ics",
  "\\\\server\\share\\invite.ics",
];
export const unsafeKeys = ["path", "filePath", "localPath", "bytes", "base64", "url", "URL", "Path"];
