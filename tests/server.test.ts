import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { getList, getDetail, getArtifact } from "../server/store";
import { handoff, guards, hash, records } from "../server/reader";
import { denied, insideWindows, references, recordedRun, readBounded, safePath } from "../server/files";
import { configSchema } from "../server/config";
import { detailSchema, emptyEvidenceMessage, readinessViewState } from "../shared/tasks";
const root = resolve(process.env.PASEO_TASKS_TEST_ROOT ?? ".validation/server-tests");
const config = { wrapper: join(root, "claude-tools").replaceAll("\\", "/"), vaultRoot: root, artifactRoots: [join(root, "archives")], ledgerPath: join(root, "ledger.jsonl"), hostLabel: "test-host", pathDirectories: [] };
const task = { id: "test-1", title: "Example", status: "in_progress", priority: 1, owner: "Operator", updated_at: "2026-11-20T12:00:00Z" };
const runId = "hr-20261120T163638Z-9ca230ad7881";
const opts = (raw: unknown = task) => ({ config, run: async (args: string[]) => args[0] === "where" ? { database_path: "/private/beads.db" } : [raw] });
test("configuration requires fixed absolute wrapper and rejects extra settings", () => { assert.equal(configSchema.parse(config).wrapper, config.wrapper); assert.throws(() => configSchema.parse({ ...config, wrapper: "/bin/sh" })); assert.throws(() => configSchema.parse({ ...config, launch: "run" })); });
test("read commands always carry all three write guards", () => { assert.deepEqual(guards, ["--json", "--readonly", "--no-auto-import", "--no-auto-flush"]); });
test("list is bounded, filters with fixed arguments and fingerprints the observed records", async () => {
 const calls: string[][] = []; const raw = Array.from({length:201}, (_, i) => ({...task, id:`test-${i}`}));
 const result = await getList("in_progress", "Operator", { config, run: async args => { calls.push(args); return args[0] === "where" ? { database_path:"/private/beads.db" } : raw; } });
 assert.equal(result.available, true); assert.equal(result.limited, true); assert.equal(result.tasks.length, 200); assert.equal(result.source.revision, hash(JSON.stringify(raw))); assert.deepEqual(calls[1], ["list", "--id", "Operator", "--limit", "2", "--status", "in_progress"]); assert.deepEqual(calls[2], ["list", "--sort", "priority", "--limit", "201", "--status", "in_progress"]);
 assert.match(result.source.warnings.join(" "), /by priority/);
});
test("exact ID search reaches tasks outside the bounded priority list and respects status", async () => {
 const calls: string[][]=[];
 const options={config,run:async(args:string[])=>{calls.push(args);if(args[0]==="where")return {database_path:"/private/beads.db"};if(args.includes("--id"))return [{...task,priority:4}];throw Error("The capped list must not hide an exact match");}};
 const result=await getList("all",task.id,options);
 assert.equal(result.available,true);assert.equal(result.tasks[0].id,task.id);assert.equal(result.limited,false);assert.deepEqual(calls[1],["list","--id",task.id,"--limit","2","--all"]);assert.equal(calls.length,2);
 calls.length=0;await getList("closed",task.id,options);assert.deepEqual(calls[1],["list","--id",task.id,"--limit","2","--status","closed"]);
 calls.length=0;await getList("active",task.id,options);assert.deepEqual(calls[1],["list","--id",task.id,"--limit","2"]);
});
test("hyphenated text and mismatched exact reads fall back to bounded search without exposing errors",async()=>{
 for(const mismatch of [false,true]) {
  const options={config,run:async(args:string[])=>{if(args[0]==="where")return {database_path:"/private/beads.db"};if(args.includes("--id")){if(mismatch)return [{...task,id:"other-1"}];throw Error("private failure");}return [{...task,title:"long-running job"}];}};
  const result=await getList("all","long-running",options);
  assert.equal(result.available,true);assert.equal(result.tasks.length,1);assert.equal(result.tasks[0].id,task.id);assert.equal(JSON.stringify(result).includes("private failure"),false);
 }
});
test("errors, unsupported rows and absent authority fail closed without leaking CLI text", async () => {
 const result = await getList("all", "", { config, run: async () => { throw Error("secret-token-private-output"); } });
 assert.equal(result.available,false); assert.equal(JSON.stringify(result).includes("secret-token"),false);
 assert.equal((await getList("all", "", opts({...task, priority:7}))).available, false);
 assert.throws(() => records([{...task, id:"--help"}]));
});
test("handoffs select newest session-end comment by timestamp, not array position", () => {
 const comments = [{id:4, created_at:"2026-11-20", text:"## Session End\nnew"}, {id:8, created_at:"2026-11-21", text:"ordinary update"}, {id:1, created_at:"2026-11-18", text:"## Session End\nold"}];
 assert.equal(handoff({...task,comments})?.text,"## Session End\nnew"); assert.equal(handoff({...task,notes:"fallback"})?.kind,"notes"); assert.equal(handoff(task),null);
});
test("malformed comment metadata cannot hide a valid session-end handoff",async()=>{
 const result=await getDetail(task.id,opts({...task,comments:[
  {id:1,created_at:"2026-11-20T12:00:00Z",text:"## Session End\nContinue safely."},
  {id:{toString:null},created_at:{toString:null},text:"## Session End\nMalformed metadata."},
  {id:{toString:null},created_at:"2026-11-20T12:00:00Z",text:"ordinary malformed ID"},
 ]}));
 assert.equal(result.available,true);assert.equal(result.handoff?.text,"## Session End\nContinue safely.");assert.equal(result.handoff?.kind,"session-end");
});
test("wrong task ID cannot expose another task; malicious ID never executes a read", async () => {
 assert.equal((await getDetail("test-2",opts())).available,false);
 let called=false; const detail=await getDetail("--help",{config,run:async()=>{called=true;return [];}}); assert.equal(called,false); assert.equal(detail.available,false);
});
test("detail exposes recorded context with revision and unknown run honestly", async () => {
 const result=await getDetail(task.id,opts({...task,notes:"notes", acceptance_criteria:"criteria",dependencies:[{id:"dep-1",title:"dependency",status:"closed",dependency_type:"blocks"}],comments:[{id:1,created_at:"2026-11-20",text:`## Session End\n${runId}`}]}));
 assert.equal(result.available,true); assert.equal(result.acceptance,"criteria"); assert.equal(result.dependencies[0].relationship,"blocks"); assert.equal(result.run?.found,false); assert.match(result.continuation,/not an instruction to launch/); assert.match(result.continuation,/Sync at that startup: unknown/);
});
test("detail ignores malformed dependency and dependent entries while preserving valid relationships", async () => {
 const result=await getDetail(task.id,opts({...task,
  dependencies:[null,"not-an-object",[],{id:"dep-valid",title:"Required parent",status:"open",dependency_type:"blocks"},{id:"dep-malformed-type",title:"Unrecognized relation",status:"open",dependency_type:{toString:null}}],
  dependents:[null,42,[],{id:"dependent-valid",title:"Child task",status:"in_progress",type:"parent"},{id:"dependent-malformed-type",title:"Unrecognized child relation",status:"open",dependency_type:{toString:null}}],
 }));
 assert.equal(result.available,true);
 assert.deepEqual(result.dependencies,[
  {id:"dep-valid",title:"Required parent",status:"open",relationship:"blocks"},
  {id:"dep-malformed-type",title:"Unrecognized relation",status:"open",relationship:"related"},
  {id:"dependent-valid",title:"Child task",status:"in_progress",relationship:"dependent: parent"},
  {id:"dependent-malformed-type",title:"Unrecognized child relation",status:"open",relationship:"dependent: related"},
 ]);
});
test("long task text is bounded and warns instead of silently implying full context",async()=>{const result=await getDetail(task.id,opts({...task,notes:"x".repeat(70000)}));assert.equal(result.available,true);assert.equal(result.notes.length,65536);assert.ok(result.source.warnings.length);assert.ok(result.continuation.length<=180000);});
test("shortened fields leave hidden artifact and run evidence ambiguous",async()=>{
 const hiddenPath=join(config.artifactRoots[0],"hidden.md");
 const hiddenArtifact=await getDetail(task.id,opts({...task,notes:`${"x".repeat(65536)} ${hiddenPath}`}));
 assert.equal(hiddenArtifact.available,true);
 assert.equal(hiddenArtifact.references.length,0);
 assert.equal(hiddenArtifact.readiness.checks.find(check=>check.id==="artifacts")?.status,"ambiguous");
 assert.match(emptyEvidenceMessage(hiddenArtifact.readiness,"artifacts","No file references are recorded for this task."),/bounded view may omit artifact links/);
 const hiddenRun=await getDetail(task.id,opts({...task,comments:[{id:1,created_at:"2026-11-20T12:00:00Z",text:`## Session End\n${"x".repeat(65536)} ${runId}`}]}));
 assert.equal(hiddenRun.available,true);
 assert.equal(hiddenRun.readiness.checks.find(check=>check.id==="run")?.status,"ambiguous");
 assert.equal(hiddenRun.readiness.checks.find(check=>check.id==="ledger")?.status,"ambiguous");
 assert.match(emptyEvidenceMessage(hiddenRun.readiness,"run","No session handoff is linked to this task."),/handoff was shortened/);
 const conflict=await getDetail(task.id,opts({...task,comments:[{id:1,created_at:"2026-11-20T12:00:00Z",text:`## Session End\n${runId} ${"x".repeat(65536)} hr-20261120T163638Z-aaaaaaaaaaaa`}]}));
 assert.equal(conflict.available,true);
 assert.equal(conflict.run,null);
 assert.equal(conflict.readiness.checks.find(check=>check.id==="run")?.status,"ambiguous");
});
test("complete handoff at the text limit retains its one run association",async()=>{
 const prefix=`## Session End\n${runId} `;
 const completeHandoff=prefix+"x".repeat(65536-prefix.length);
 const detail=await getDetail(task.id,opts({...task,comments:[{id:1,created_at:"2026-11-20T12:00:00Z",text:completeHandoff}]}));
 assert.equal(detail.available,true);
 assert.equal(detail.handoff?.text.length,65536);
 assert.equal(detail.run?.id,runId);
 assert.equal(detail.readiness.checks.find(check=>check.id==="run")?.status,"present");
 assert.equal(detail.source.warnings.some(warning=>warning.startsWith("Long text was shortened")),false);
});
test("an older unselected long comment does not obscure absent artifact references",async()=>{
 const detail=await getDetail(task.id,opts({...task,comments:[
  {id:1,created_at:"2026-11-20T12:00:00Z",text:`## Session End\n${runId}`},
  {id:2,created_at:"2026-11-19T12:00:00Z",text:"older "+"x".repeat(65536)},
 ]}));
 assert.equal(detail.available,true);
 assert.equal(detail.references.length,0);
 assert.equal(detail.readiness.checks.find(check=>check.id==="artifacts")?.status,"missing");
 assert.equal(detail.source.warnings.some(warning=>warning.startsWith("Long text was shortened")),false);
 assert.equal(emptyEvidenceMessage(detail.readiness,"artifacts","No file references are recorded for this task."),"No file references are recorded for this task.");
});
test("run linkage requires one explicit ID and a matching session-start; no newest-run inference",async()=>{
 await mkdir(root,{recursive:true});await writeFile(config.ledgerPath,JSON.stringify({event:"session-start",harness_run_id:runId,project_dir:"/work/repo",branch:"main",sync_status:"updated",timestamp:"2026-11-20"})+"\n");
 try {assert.equal((await recordedRun(config,runId))?.branch,"main");assert.equal(await recordedRun(config,"no explicit run"),null);assert.equal(await recordedRun(config,runId+" hr-20261120T163638Z-aaaaaaaaaaaa"),null);} finally{await rm(config.ledgerPath);}
});
test("run linkage skips malformed ledger rows after a matching session-start",async()=>{
 await mkdir(root,{recursive:true});
 const start=JSON.stringify({event:"session-start",harness_run_id:runId,project_dir:"/work/repo",branch:"main",sync_status:"updated",timestamp:"2026-11-20"});
 await writeFile(config.ledgerPath,[start,"null","[]","42",JSON.stringify("scalar"),"{malformed"].join("\n")+"\n");
 try {assert.deepEqual(await recordedRun(config,runId),{id:runId,found:true,project:"/work/repo",branch:"main",syncStatus:"updated",timestamp:"2026-11-20",contextTrusted:null,outcome:null});} finally{await rm(config.ledgerPath);}
});
test("artifact preview permits only references in the selected task and hashes exact content",async()=>{
 await mkdir(config.artifactRoots[0],{recursive:true});const path=join(config.artifactRoots[0],"proof.md");await writeFile(path,"test evidence\n");
 const options=opts({...task,notes:`[Proof](${path}:12)`});const detail=await getDetail(task.id,options);assert.equal(detail.references.length,1);
 const result=await getArtifact(task.id,detail.references[0].id,options);assert.equal(result.available,true);assert.equal(result.sha256,hash("test evidence\n"));assert.equal(result.text,"test evidence\n");assert.equal((await getArtifact(task.id,"a".repeat(24),options)).available,false);
});
test("artifact traversal, secret paths, outside symlinks, binary and oversized files are rejected",async()=>{
 await mkdir(config.artifactRoots[0],{recursive:true});const outside=join(root,"outside.md");await writeFile(outside,"outside");const link=join(config.artifactRoots[0],"escape.md");await rm(link,{force:true});await symlink(outside,link);
 assert.equal(references(config,`${config.artifactRoots[0]}/../outside.md`).length,0);assert.equal(references(config,`${config.artifactRoots[0]}/secrets/key.json`).length,0);await assert.rejects(()=>safePath(config,link));await assert.rejects(()=>safePath(config,outside));
 const binary=join(config.artifactRoots[0],"binary.txt");await writeFile(binary,Buffer.from([0,1]));await assert.rejects(()=>readBounded(binary));const big=join(config.artifactRoots[0],"big.txt");await writeFile(big,"x".repeat(262145));await assert.rejects(()=>readBounded(big));
});
test("Windows root escapes and sensitive backslash segments are rejected",()=>{
 assert.equal(insideWindows("C:\\safe","C:\\safe\\archives\\proof.md"),true);
 assert.equal(insideWindows("C:\\safe","C:\\safe\\..\\private\\secret.md"),false);
 assert.equal(insideWindows("C:\\safe","C:\\safe\\..\\secret.md"),false);
 assert.equal(insideWindows("C:\\safe","D:\\safe\\proof.md"),false);
 assert.equal(denied("C:\\safe\\secrets\\key.json"),true);
 assert.equal(denied("C:\\safe\\shared\\reference\\private.md"),true);
 assert.equal(denied("C:\\safe\\archives\\proof.md"),false);
});
test("exact closeout receipt binds required roles, bytes, run, task and revision",async()=>{
 const fixtureRoot=join(root,"bound-evidence"), artifactRoot=join(fixtureRoot,"archives");
 const profileDir=join(fixtureRoot,"claude_workspace","shared","harness","task-classes");
 const artifactPath=join(artifactRoot,"artifact proof.md"), reviewPath=join(artifactRoot,"review proof.md"), ledgerPath=join(fixtureRoot,"ledger.jsonl");
 await mkdir(artifactRoot,{recursive:true});await mkdir(profileDir,{recursive:true});
 await writeFile(artifactPath,"artifact bytes\n");await writeFile(reviewPath,"review bytes\n");
 const profile="artifact_template: artifact.md\nreview_template: review.md\n";
 await writeFile(join(profileDir,"feature.yaml"),profile);
 const localConfig={...config,vaultRoot:fixtureRoot,artifactRoots:[artifactRoot],ledgerPath};
 const raw={...task,acceptance_criteria:"Check the declared evidence",notes:"",comments:[{id:1,created_at:task.updated_at,text:`## Session End\n${runId}`}]};
 const startup=(change:Record<string,unknown>={})=>({event:"session-start",harness_run_id:runId,project_dir:"/work/repo",timestamp:"2026-11-20T10:00:00Z",context_trusted:true,outcome:"success",...change});
 const read=()=>getDetail(task.id,{config:localConfig,run:async args=>args[0]==="where"?{database_path:"/private/beads.db"}:[raw]});
 const writeLedger=async(receipts:Record<string,unknown>[],start=startup())=>writeFile(ledgerPath,[start,...receipts.map(task_evidence=>({event:"session-end",harness_run_id:runId,task_evidence}))].map(item=>JSON.stringify(item)).join("\n")+"\n");
 try {
  await writeLedger([]);
  const before=await read();assert.equal(before.readiness.state,"ambiguous");
  const required=[{role:"artifact",path:artifactPath,sha256:hash("artifact bytes\n")},{role:"review",path:reviewPath,sha256:hash("review bytes\n")}];
  const receipt={version:1,status:"bound",task_id:task.id,harness_run_id:runId,task_class:"feature",harness_check_status:"ok",source_revision:before.source.revision,profile_sha256:hash(profile),repo:"/work/repo",source_files:[],required};
  await writeLedger([receipt]);
  const ready=await read();assert.equal(ready.readiness.state,"ready");assert.equal(ready.requiredEvidence.length,2);
  assert.ok(ready.requiredEvidence.every(item=>item.status==="present" && item.referenceId));
  assert.deepEqual(new Set(ready.references.map(item=>item.path)),new Set([artifactPath,reviewPath]));
  const artifactOnlyProfile="artifact_template: artifact.md\nreview_template: none\n";
  await writeFile(join(profileDir,"feature.yaml"),artifactOnlyProfile);
  await writeLedger([{...receipt,profile_sha256:hash(artifactOnlyProfile),required:[required[0]]}]);
  assert.equal((await read()).readiness.state,"ready");
  await writeFile(join(profileDir,"feature.yaml"),profile);
  await writeLedger([{...receipt,task_id:"other-task"}]);assert.equal((await read()).readiness.state,"stale");
  await writeLedger([{...receipt,harness_run_id:"hr-20261120T163638Z-aaaaaaaaaaaa"}]);assert.notEqual((await read()).readiness.state,"ready");
  await writeLedger([{...receipt,source_revision:hash("older record")}]);assert.equal((await read()).readiness.state,"stale");
  await writeLedger([receipt]);await writeFile(artifactPath,"changed bytes\n");assert.equal((await read()).readiness.state,"stale");
  await writeFile(artifactPath,"artifact bytes\n");
  await writeLedger([{...receipt,required:[required[0]]}]);assert.equal((await read()).readiness.state,"ambiguous");
  await writeLedger([{...receipt,required:[required[0],{...required[0],role:"review"}]}]);assert.equal((await read()).readiness.state,"ambiguous");
  await writeLedger([{...receipt,required:[required[0],{...required[0]}]}]);assert.equal((await read()).readiness.state,"ambiguous");
  await writeLedger([receipt,{...receipt,source_revision:hash("conflict")}]);assert.equal((await read()).readiness.state,"ambiguous");
  await writeLedger([receipt],startup({outcome:"failed"}));assert.equal((await read()).readiness.state,"stale");
  await writeLedger([receipt]);await writeFile(join(profileDir,"feature.yaml"),profile+"required_artifacts:\n  - another\n");assert.equal((await read()).readiness.state,"ambiguous");
 } finally {await rm(fixtureRoot,{recursive:true,force:true});}
});
test("evidence presence never treats a readable file or untrusted startup as validated readiness",async()=>{
 const evidenceRoot=join(root,"readiness");const artifactRoot=join(evidenceRoot,"archives");
 const path=join(artifactRoot,"proof.md");const ledgerPath=join(evidenceRoot,"ledger.jsonl");
 await mkdir(artifactRoot,{recursive:true});await writeFile(path,"verified bytes\n");
 const startup=(change:Record<string,unknown>={})=>JSON.stringify({event:"session-start",harness_run_id:runId,project_dir:"/work/repo",branch:"main",timestamp:"2026-11-20T10:00:00Z",context_trusted:true,outcome:"success",...change})+"\n";
 await writeFile(ledgerPath,startup());
 const localConfig={...config,artifactRoots:[artifactRoot],ledgerPath};
 const comment=(text:string)=>[{id:1,created_at:"2026-11-20T12:00:00Z",text:`## Session End\n${text}`}];
 const fixtureTask=(change:Record<string,unknown>={})=>({...task,updated_at:"2026-11-20T12:00:00Z",acceptance_criteria:"Check proof",notes:path,comments:comment(runId),...change});
 const calls:string[][]=[];
 const read=async(raw:unknown)=>getDetail(task.id,{config:localConfig,run:async(args:string[])=>{calls.push(args);return args[0]==="where"?{database_path:"/private/beads.db"}:[raw];}});
 try {
  const presence=await read(fixtureTask());assert.equal(presence.available,true);assert.equal(presence.readiness.state,"ambiguous");assert.equal(presence.readiness.checks.find(check=>check.id==="artifacts")?.referenceIds[0],presence.references[0].id);
  assert.match(presence.readiness.checks.find(check=>check.id==="artifacts")?.detail ?? "",/no required-evidence closeout receipt/);
  const partial=await read(fixtureTask({acceptance_criteria:""}));assert.equal(partial.readiness.state,"missing");
  const ambiguous=await read(fixtureTask({comments:comment(`${runId} hr-20261120T163638Z-aaaaaaaaaaaa`)}));assert.equal(ambiguous.readiness.state,"ambiguous");assert.equal(ambiguous.run,null);
  const stale=await read(fixtureTask({updated_at:"2026-11-21T12:00:00Z"}));assert.equal(stale.readiness.state,"stale");
  const truncated=await read(fixtureTask({description:"x".repeat(70000)}));assert.equal(truncated.readiness.state,"ambiguous");
  const invalidTime=await read(fixtureTask({updated_at:"not-a-date"}));assert.equal(invalidTime.readiness.state,"ambiguous");
  const futureTime=await read(fixtureTask({updated_at:"2099-01-01T00:00:00Z"}));assert.equal(futureTime.readiness.state,"ambiguous");
  const lookupStart=performance.now();const callStart=calls.length;
  for(let index=0;index<10;index++) assert.equal((await read(fixtureTask())).readiness.state,"ambiguous");
  assert.equal(calls.length-callStart,20);
  console.log(`readiness repeated lookup: 10 reads, 20 wrapper calls, ${Math.round(performance.now()-lookupStart)} ms`);
  await writeFile(ledgerPath,startup({outcome:"failed"}));const failed=await read(fixtureTask());assert.equal(failed.readiness.state,"stale");
  await writeFile(ledgerPath,startup({context_trusted:false}));const untrusted=await read(fixtureTask());assert.equal(untrusted.readiness.state,"stale");
  await writeFile(ledgerPath,startup({context_trusted:undefined,outcome:undefined}));const unknownStartup=await read(fixtureTask());assert.equal(unknownStartup.readiness.state,"ambiguous");
  await writeFile(ledgerPath,startup({timestamp:"not-a-date"}));const unknownStartupTime=await read(fixtureTask());assert.equal(unknownStartupTime.readiness.state,"ambiguous");
  await rm(path);const missingFile=await read(fixtureTask());assert.equal(missingFile.readiness.state,"stale");
  assert.equal(readinessViewState(presence.readiness.state,true),"unknown · reconnect and refresh");
  assert.equal(readinessViewState(presence.readiness.state,false),"ambiguous · presence only");
  const {readiness: _readiness,...olderHostPayload}=presence;const olderHost=detailSchema.parse(olderHostPayload);assert.equal(olderHost.readiness.state,"unknown");assert.equal(olderHost.readiness.checkedAt,null);assert.match(emptyEvidenceMessage(olderHost.readiness,"artifacts","No file references are recorded for this task."),/host did not provide an evidence check/);
  assert.equal(calls.length,44);assert.deepEqual(calls.map(args=>args[0]),Array.from({length:22},()=>["where","show"]).flat());
  assert.equal([presence,partial,ambiguous,stale,truncated,invalidTime,futureTime,failed,untrusted,unknownStartup,unknownStartupTime,missingFile].filter(detail=>detail.readiness.state==="ready").length,0);
 } finally {await rm(evidenceRoot,{recursive:true,force:true});}
});
