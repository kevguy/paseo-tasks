import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, extname, sep, win32 } from "node:path";
import type { Config } from "./config";
import type { TaskDetail } from "../shared/tasks";
import { hash } from "./reader";
import { z } from "zod";
import { taskId } from "../shared/tasks";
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
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size > cap) throw new Error("This file is too large or is not a regular text file.");
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    const opened = await lstat(path);
    if (!stat.isFile() || stat.size > cap || !opened.isFile() || before.dev !== stat.dev || before.ino !== stat.ino || before.dev !== opened.dev || before.ino !== opened.ino) throw new Error("This file is too large, changed or is not a regular text file.");
    const bytes = Buffer.alloc(cap + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > cap) throw new Error("This file is too large.");
    const body = bytes.subarray(0, bytesRead);
    if (body.includes(0)) throw new Error("This file is not text.");
    new TextDecoder("utf-8", { fatal: true }).decode(body);
    const after = await lstat(path);
    if (!after.isFile() || after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error("This file changed during read.");
    return body;
  } finally { await handle.close(); }
}
export function references(config: Config, body: string, explicitPaths: string[] = []): TaskDetail["references"] {
  const found = new Map<string, TaskDetail["references"][number]>();
  // References are data, never commands. Only local explicit paths are candidates.
  const barePattern = /(?<![A-Za-z0-9._\\/-])(?:[A-Za-z]:[\\/]|\\\\|\/|claude_workspace[\\/])[^\s<>"'\x60()[\]{}]+/gi;
  const delimitedPattern = /\[[^\]\n]{0,200}\]\(((?:[^()\n]|\([^()\n]{0,200}\)){1,4096})\)|<([^<>\n]{1,4096})>|\x60([^\x60\n]{1,4096})\x60/g;
  const supported = /\.(?:md|txt|json|log)(?::\d+(?:-\d+)?)?$/i;
  const windowsAbsolute = (path: string) => /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/.test(path);
  const literalToken = (raw: string): string | null => {
    if (raw.length > 4096) return null;
    const windowsPath = windowsAbsolute(raw) || (!isAbsolute(raw) && windowsAbsolute(config.vaultRoot));
    // '?' is illegal in Windows filenames. POSIX may use it literally, so
    // choose the complete supported name before considering suffix markers.
    const token = windowsPath && raw.includes("?") ? raw.slice(0, raw.indexOf("?")) : raw;
    if (supported.test(token)) return token;
    const markers = [...token.matchAll(/[?#]/g)];
    for (let i = markers.length - 1; i >= 0; i--) {
      const prefix = token.slice(0, markers[i].index);
      if (supported.test(prefix)) return prefix;
    }
    return null;
  };
  const bareToken = (raw: string) => literalToken(raw.replace(/[.,;!:]+$/, ""));
  const reference = (clean: string): TaskDetail["references"][number] | null => {
    if (clean.length > 4096 || denied(clean)) return null;
    if (clean.startsWith("claude_workspace\\") && !windowsAbsolute(config.vaultRoot)) return null;
    const useWindows = windowsAbsolute(clean) || (!isAbsolute(clean) && windowsAbsolute(config.vaultRoot));
    if (useWindows && clean.includes("?")) return null;
    const ops = useWindows ? win32 : { isAbsolute, resolve, relative, sep };
    if (process.platform === "win32" && ops.isAbsolute(clean) && !windowsAbsolute(clean)) return null;
    if (!ops.isAbsolute(clean) && !/^claude_workspace[\\/]/.test(clean)) return null;
    const path = ops.isAbsolute(clean) ? ops.resolve(clean) : ops.resolve(config.vaultRoot, clean);
    if (!config.artifactRoots.some(root => windowsAbsolute(root) === useWindows && inside(ops.resolve(root), path, ops))) return null;
    const label = ops.relative(config.vaultRoot, path);
    if (path.length > 4096 || label.length > 4096) return null;
    const id = hash(path).slice(0, 24);
    return { id, path, label };
  };
  const add = (clean: string) => {
    const item = reference(clean);
    if (item) found.set(item.id, item);
  };
  for (const path of explicitPaths) {
    add(path);
    if (found.size === 30) return [...found.values()];
  }
  const spans: { start: number; end: number }[] = [];
  const candidates: { index: number; path: string }[] = [];
  for (const match of body.matchAll(delimitedPattern)) {
    const index = match.index ?? 0;
    let path = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    const link = match[1] !== undefined;
    const angle = match[2] !== undefined;
    const pathLike = /^(?:[A-Za-z]:[\\/]|\\\\|\/|claude_workspace[\\/])/i.test(path);
    if (link) {
      path = path.replace(/\s+(?:"[^"\n]{0,200}"|'[^'\n]{0,200}'|\([^()\n]{0,200}\))$/, "").trim();
      if (path.startsWith("<") && path.endsWith(">")) path = path.slice(1, -1);
      path = path.split(/[?#]/, 1)[0];
    } else path = literalToken(path) ?? "";
    const clean = path.replace(/:\d+(?:-\d+)?$/, "");
    const accepted = supported.test(path) && reference(clean);
    // Links and angle destinations are single tokens even when rejected. A
    // rejected code span with prose may still contain a valid bare path.
    if (link || angle || (pathLike && (accepted || !/\s/.test(match[3] ?? "")))) spans.push({ start: index, end: index + match[0].length });
    if (!accepted) continue;
    candidates.push({ index, path });
  }
  let spanIndex = 0;
  for (const match of body.matchAll(barePattern)) {
    const index = match.index ?? 0;
    while (spanIndex < spans.length && spans[spanIndex].end <= index) spanIndex++;
    if (spanIndex < spans.length && spans[spanIndex].start <= index) continue;
    if (match[0].startsWith("//") && /(?:^|[^A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:$/.test(body.slice(Math.max(0, index - 128), index))) continue;
    const path = bareToken(match[0]);
    if (path) candidates.push({ index, path });
  }
  for (const candidate of candidates.sort((a, b) => a.index - b.index)) {
    add(candidate.path.replace(/:\d+(?:-\d+)?$/, ""));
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
    const before = await lstat(config.ledgerPath);
    if (!before.isFile() || before.isSymbolicLink()) return unknown;
    const file = await open(config.ledgerPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let tail: string;
    try {
      const stat = await file.stat();
      const opened = await lstat(config.ledgerPath);
      if (!stat.isFile() || !opened.isFile() || before.dev !== stat.dev || before.ino !== stat.ino || before.dev !== opened.dev || before.ino !== opened.ino) return unknown;
      const start = Math.max(0, stat.size - 2 * 1024 * 1024);
      const buf = Buffer.alloc(stat.size - start);
      const { bytesRead } = await file.read(buf, 0, buf.length, start);
      tail = buf.subarray(0, bytesRead).toString("utf8");
      if (start) tail = tail.slice(tail.indexOf("\n") + 1);
      const after = await lstat(config.ledgerPath);
      if (!after.isFile() || after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) return unknown;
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

const shaSchema = z.string().regex(/^[a-f0-9]{64}$/);
const receiptPath = z.string().min(1).max(4096).refine(isAbsolute);
const boundReceiptSchema = z.object({
  version: z.literal(1), status: z.literal("bound"), task_id: taskId,
  harness_run_id: z.string().regex(/^hr-\d{8}T\d{6}Z-[a-f0-9]{8,64}$/),
  task_class: z.string().regex(/^[a-z][a-z0-9-]{0,80}$/), harness_check_status: z.literal("ok"),
  source_revision: shaSchema, profile_sha256: shaSchema, repo: receiptPath,
  source_files: z.array(z.object({ path: receiptPath, sha256: shaSchema }).strict()).max(30)
    .refine(files => new Set(files.map(file => file.path)).size === files.length),
  required: z.array(z.object({ role: z.enum(["artifact", "review"]), path: receiptPath, sha256: shaSchema }).strict()).min(1).max(2),
}).strict();
export type EvidenceReceipt = z.infer<typeof boundReceiptSchema>;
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
    const parsed = boundReceiptSchema.safeParse(endings[0]);
    if (!parsed.success || parsed.data.harness_run_id !== runId) return { state: "ambiguous", receipt: null };
    return { state: "bound", receipt: parsed.data };
  } catch { return { state: "ambiguous", receipt: null }; }
}
