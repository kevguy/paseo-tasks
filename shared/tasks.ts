import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
export const taskId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/);
export const filterSchema = z.enum(["active", "in_progress", "open", "blocked", "closed", "all"]);
const short = z.string().max(4096);
export const rowSchema = z.object({ id: taskId, title: short, status: z.string().max(100), priority: z.number().int().min(0).max(4).nullable(), owner: short.nullable(), updatedAt: short.nullable(), type: short.nullable() });
export const sourceSchema = z.object({ host: short, observedAt: short, path: short.nullable(), revision: short.nullable(), warnings: z.array(short).max(30) });
export const listSchema = z.object({ source: sourceSchema, available: z.boolean(), error: short.nullable(), tasks: z.array(rowSchema).max(200), limited: z.boolean() });
export const handoffSchema = z.object({ text: z.string().max(65536), author: short.nullable(), createdAt: short.nullable(), kind: z.enum(["session-end", "latest-comment", "notes"]) });
export const runSchema = z.object({ id: short, found: z.boolean(), project: short.nullable(), branch: short.nullable(), syncStatus: short.nullable(), timestamp: short.nullable(), contextTrusted: z.boolean().nullable().optional(), outcome: short.nullable().optional() });
export const referenceSchema = z.object({ id: z.string().max(80), label: short, path: short });
export const evidenceCheckSchema = z.object({ id: z.enum(["acceptance", "handoff", "run", "ledger", "artifacts", "revision"]), status: z.enum(["present", "missing", "ambiguous", "stale"]), detail: short, referenceIds: z.array(referenceSchema.shape.id).max(30) });
export const requiredEvidenceSchema = z.object({ role: z.enum(["artifact", "review"]), path: short, sha256: z.string().regex(/^[a-f0-9]{64}$/), status: z.enum(["present", "missing", "ambiguous", "stale"]), referenceId: referenceSchema.shape.id.nullable() });
export const readinessSchema = z.object({ state: z.enum(["ready", "missing", "ambiguous", "stale", "unknown"]), checkedAt: short.nullable(), checks: z.array(evidenceCheckSchema).length(6) });
export function unknownReadiness() { return readinessSchema.parse({ state: "unknown", checkedAt: null, checks: (["acceptance", "handoff", "run", "ledger", "artifacts", "revision"] as const).map(id => ({ id, status: "ambiguous", detail: "This host did not provide an evidence check; inspect the authoritative task record.", referenceIds: [] })) }); }
export function readinessViewState(state: z.infer<typeof readinessSchema>["state"], uncertain: boolean): string { return uncertain ? "unknown · reconnect and refresh" : state === "ambiguous" ? "ambiguous · presence only" : state; }
export function emptyEvidenceMessage(readiness: z.infer<typeof readinessSchema>, id: "run" | "artifacts", missingMessage: string): string {
  const check = readiness.checks.find(item => item.id === id);
  return check?.status === "ambiguous" ? check.detail : missingMessage;
}
export const detailSchema = z.object({ source: sourceSchema, available: z.boolean(), error: short.nullable(), task: rowSchema.nullable(), description: z.string().max(65536), notes: z.string().max(65536), acceptance: z.string().max(65536), dependencies: z.array(z.object({ id: short, title: short, status: short, relationship: short })).max(100), handoff: handoffSchema.nullable(), run: runSchema.nullable(), references: z.array(referenceSchema).max(30), requiredEvidence: z.array(requiredEvidenceSchema).max(2).default([]), readiness: readinessSchema.default(unknownReadiness), continuation: z.string().max(180000) });
export const artifactSchema = z.object({ available: z.boolean(), error: short.nullable(), path: short.nullable(), sha256: short.nullable(), observedAt: short, text: z.string().max(262144) });
export type TaskRow = z.infer<typeof rowSchema>;
export type TaskList = z.infer<typeof listSchema>;
export type TaskDetail = z.infer<typeof detailSchema>;
export type TaskArtifact = z.infer<typeof artifactSchema>;
export const listRpc = defineRpc({ name: "tasks.list", input: z.object({ filter: filterSchema.default("active"), search: z.string().max(200).default("") }), output: listSchema });
export const detailRpc = defineRpc({ name: "tasks.detail", input: z.object({ id: taskId }), output: detailSchema });
export const artifactRpc = defineRpc({ name: "tasks.artifact", input: z.object({ id: taskId, referenceId: z.string().regex(/^[a-f0-9]{24}$/) }), output: artifactSchema });
