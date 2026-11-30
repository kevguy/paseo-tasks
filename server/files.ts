import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, extname, sep, win32 } from "node:path";
import type { Config } from "./config";
import type { TaskDetail } from "../shared/tasks";
import { hash } from "./reader";
const MAX_FILE = 256 * 1024;
export function inside(root: string, path: string, pathOps = { relative, isAbsolute, sep }): boolean {
  const rel = pathOps.relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${pathOps.sep}`) && !pathOps.isAbsolute(rel);
}
export const denied = (path: string) => /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.aws|\.config|\.git|\.paseo|node_modules|credentials?(?:\.[^\\/]*)?|secrets?(?:\.[^\\/]*)?|shared[\\/]reference)(?:[\\/]|$)/i.test(path);
export const insideWindows = (root: string, path: string) => inside(root, path, win32);
export async function safePath(config: Config, candidate: string): Promise<string> {
  if (!isAbsolute(candidate) || denied(candidate) || ![".md", ".txt", ".json", ".log"].includes(extname(candidate).toLowerCase())) throw new Error("This reference is not permitted for preview.");
  const resolved = await realpath(candidate);
  if (denied(resolved)) throw new Error("This reference is not permitted for preview.");
  const roots = await Promise.all(config.artifactRoots.map(root => realpath(root).catch(() => "")));
  if (!roots.some(root => root && inside(root, resolved))) throw new Error("This reference is outside the configured preview folders.");
  return resolved;
}
export async function readBounded(path: string, cap = MAX_FILE): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > cap) throw new Error("This file is too large or is not a regular text file.");
    const bytes = Buffer.alloc(cap + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > cap) throw new Error("This file is too large.");
    const body = bytes.subarray(0, bytesRead);
    if (body.includes(0)) throw new Error("This file is not text.");
    new TextDecoder("utf-8", { fatal: true }).decode(body);
    return body;
  } finally { await handle.close(); }
}
export function references(config: Config, body: string, explicitPaths: string[] = []): TaskDetail["references"] {
  const found = new Map<string, TaskDetail["references"][number]>();
  // References are data, never commands. Only local explicit paths are candidates.
  const pattern = /(?:\/[^\s<>"'`()[\]{}]+|claude_workspace\/[^\s<>"'`()[\]{}]+)\.(?:md|txt|json|log)(?::\d+(?:-\d+)?)?/g;
  const add = (clean: string) => {
    if (clean.length > 4096 || denied(clean)) return;
    const path = isAbsolute(clean) ? resolve(clean) : resolve(config.vaultRoot, clean);
    if (!config.artifactRoots.some(root => inside(resolve(root), path))) return;
    const id = hash(path).slice(0, 24);
    found.set(id, { id, path, label: relative(config.vaultRoot, path) });
  };
  for (const path of explicitPaths) {
    add(path);
    if (found.size === 30) return [...found.values()];
  }
  for (const match of body.matchAll(pattern)) {
    add(match[0].replace(/:\d+(?:-\d+)?$/, ""));
    if (found.size === 30) break;
  }
  return [...found.values()];
}
export async function recordedRun(config: Config, body: string): Promise<TaskDetail["run"]> {
  const ids = [...new Set(body.match(/\bhr-\d{8}T\d{6}Z-[a-f0-9]{8,64}\b/g) ?? [])];
  if (ids.length !== 1) return null; // Ambiguous comments are not an association.
  const id = ids[0];
  const unknown = { id, found: false, project: null, branch: null, syncStatus: null, timestamp: null, contextTrusted: null, outcome: null };
  try {
    const file = await open(config.ledgerPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let tail: string;
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return unknown;
      const start = Math.max(0, stat.size - 2 * 1024 * 1024);
      const buf = Buffer.alloc(stat.size - start);
      const { bytesRead } = await file.read(buf, 0, buf.length, start);
      tail = buf.subarray(0, bytesRead).toString("utf8");
      if (start) tail = tail.slice(tail.indexOf("\n") + 1);
    } finally { await file.close(); }
    for (const line of tail.split("\n").reverse()) {
      let entry; try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      if (entry.harness_run_id !== id || entry.event !== "session-start") continue;
      const str = (x: unknown) => typeof x === "string" ? x.slice(0, 4096) : null;
      return { id, found: true, project: str(entry.project_dir ?? entry.project_root), branch: str(entry.branch), syncStatus: str(entry.sync_status), timestamp: str(entry.timestamp), contextTrusted: typeof entry.context_trusted === "boolean" ? entry.context_trusted : null, outcome: str(entry.outcome) };
    }
  } catch { /* Missing ledger is explicitly unknown. */ }
  return unknown;
}

export type EvidenceReceipt = { version: 1; status: "bound"; task_id: string; harness_run_id: string; task_class: string; harness_check_status: "ok"; source_revision: string; profile_sha256: string; repo: string; source_files: { path: string; sha256: string }[]; required: { role: "artifact" | "review"; path: string; sha256: string }[] };
export async function recordedEvidence(config: Config, runId: string): Promise<{ state: "missing" | "ambiguous" | "bound"; receipt: EvidenceReceipt | null }> {
  if (!/^hr-\d{8}T\d{6}Z-[a-f0-9]{8,64}$/.test(runId)) return { state: "missing", receipt: null };
  try {
    // A complete bounded read is needed to detect older conflicting receipts.
    const body = (await readBounded(config.ledgerPath, 8 * 1024 * 1024)).toString("utf8");
    const endings: unknown[] = [];
    for (const line of body.split("\n")) {
      if (!line) continue;
      let entry: unknown; try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const row = entry as Record<string, unknown>;
      if (row.event === "session-end" && row.harness_run_id === runId) endings.push(row.task_evidence);
    }
    if (!endings.length) return { state: "missing", receipt: null };
    if (endings.some(item => !item || typeof item !== "object" || Array.isArray(item))) return { state: "ambiguous", receipt: null };
    const unique = new Set(endings.map(item => JSON.stringify(item)));
    if (unique.size !== 1) return { state: "ambiguous", receipt: null };
    const item = endings[0] as Record<string, unknown>;
    const sha = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
    const roles = new Set(["artifact", "review"]);
    if (item.version !== 1 || item.status !== "bound" || item.harness_check_status !== "ok" || item.harness_run_id !== runId ||
        typeof item.task_id !== "string" || typeof item.task_class !== "string" || typeof item.repo !== "string" ||
        !sha(item.source_revision) || !sha(item.profile_sha256) || !Array.isArray(item.required) || item.required.length < 1 || item.required.length > 2 ||
        !item.required.every((part: unknown) => !!part && typeof part === "object" && !Array.isArray(part) && roles.has((part as Record<string, unknown>).role as string) && typeof (part as Record<string, unknown>).path === "string" && sha((part as Record<string, unknown>).sha256))) return { state: "ambiguous", receipt: null };
    return { state: "bound", receipt: item as EvidenceReceipt };
  } catch { return { state: "ambiguous", receipt: null }; }
}
