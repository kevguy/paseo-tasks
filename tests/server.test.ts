import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { resolve, join, win32 } from "node:path";
import { getList, getDetail, getArtifact } from "../server/store";
import { authority, handoff, guards, hash, records, runnerEnvironment } from "../server/reader";
import { denied, insideWindows, references, recordedRun, readBounded, safePath } from "../server/files";
import { configSchema } from "../server/config";
import { detailSchema, emptyEvidenceMessage, readinessViewState } from "../shared/tasks";
const root = resolve(process.env.PASEO_TASKS_TEST_ROOT ?? ".validation/server-tests");
const config = { wrapper: join(root, "claude-tools").replaceAll("\\", "/"), vaultRoot: root, artifactRoots: [join(root, "archives")], ledgerPath: join(root, "ledger.jsonl"), hostLabel: "test-host", pathDirectories: [] };
const task = { id: "test-1", title: "Example", status: "in_progress", priority: 1, owner: "Operator", updated_at: "2026-11-20T12:00:00Z" };
const runId = "hr-20261120T163638Z-9ca230ad7881";
const opts = (raw: unknown = task) => ({ config, run: async (args: string[]) => args[0] === "where" ? { database_path: "/private/beads.db" } : [raw] });
test("configuration requires fixed absolute wrapper and rejects extra settings", () => { assert.equal(configSchema.parse(config).wrapper, config.wrapper); assert.throws(() => configSchema.parse({ ...config, wrapper: "/bin/sh" })); assert.throws(() => configSchema.parse({ ...config, launch: "run" })); });
test("configuration accepts a Windows helper path and still rejects a different executable", () => {
 const windows={...config,wrapper:"C:\\Users\\Operator\\Projects\\Obsidian-Vault\\claude_workspace\\tools\\claude-tools",vaultRoot:"C:\\Users\\Operator\\Projects\\Obsidian-Vault",ledgerPath:"C:\\Users\\Operator\\ledger.jsonl",artifactRoots:["C:\\Users\\Operator\\archives"],pathDirectories:[]};
 assert.equal(configSchema.parse(windows).wrapper,windows.wrapper);
 assert.throws(()=>configSchema.parse({...windows,wrapper:"C:\\Windows\\System32\\cmd.exe"}));
});
test("Python setup filters Beads overrides and emits a config accepted on this platform", async () => {
 const home=join(root,"configure-home");await mkdir(home,{recursive:true});
 const script=String.raw`import json, os, runpy, subprocess, sys
from pathlib import Path
from types import SimpleNamespace
home = Path(sys.argv[1])
Path.home = classmethod(lambda cls: home)
vault = home / "Projects/Obsidian-Vault"
beads = vault / "claude_workspace/machines/test-host/beads"
beads.mkdir(parents=True, exist_ok=True)
(beads / "beads.db").write_bytes(b"fixture")
def fake_run(args, **kwargs):
    env = kwargs["env"]
    assert "BEADS_DIR" not in env and "BD_STORE" not in env
    assert env.get("KEEP") == "present"
    return SimpleNamespace(stdout=json.dumps({"path": str(beads), "database_path": str(beads / "beads.db")}))
subprocess.run = fake_run
runpy.run_path(sys.argv[2], run_name="__main__")
print(json.dumps(json.loads((home / ".paseo-tasks/config.json").read_text())))`;
 try {
  const python=process.platform==="win32"?"python":"python3";
  const result=spawnSync(python,["-c",script,home,resolve("examples/configure.py")],{encoding:"utf8",env:{...process.env,BEADS_DIR:"wrong",BD_STORE:"wrong",KEEP:"present"}});
  assert.equal(result.status,0,result.stderr || result.stdout);
  const generated=JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1) ?? "");
  assert.equal(configSchema.parse(generated).wrapper,generated.wrapper);
 } finally {await rm(home,{recursive:true,force:true});}
});
test("read commands always carry all three write guards", () => { assert.deepEqual(guards, ["--json", "--readonly", "--no-auto-import", "--no-auto-flush"]); });
test("Beads authority accepts a Windows drive path", async () => {
 assert.equal(await authority(async () => ({database_path:"C:\\safe\\.beads\\beads.db"})), "C:\\safe\\.beads\\beads.db");
});
test("runner environment clears Beads overrides and uses platform PATH rules",()=>{
 const inherited={BEADS_DIR:"wrong",BD_STORE:"wrong",Path:"C:\\Windows\\System32",OTHER:"keep"};
 const windows=runnerEnvironment({...config,pathDirectories:["C:\\tools"]},inherited,"win32");
 assert.equal(windows.BEADS_DIR,undefined);assert.equal(windows.BD_STORE,undefined);
 assert.equal(windows.OTHER,"keep");assert.equal(windows.GIT_OPTIONAL_LOCKS,"0");
 assert.equal(windows.PATH,"C:\\tools;C:\\Windows\\System32");
 const unix=runnerEnvironment(config,{BEADS_DIR:"wrong",PATH:"/usr/custom",OTHER:"keep"},"darwin");
 assert.equal(unix.BEADS_DIR,undefined);assert.equal(unix.OTHER,"keep");assert.ok(unix.PATH?.endsWith(":/usr/custom"));
});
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
test("run linkage rejects a symlink ledger without exposing its target",async()=>{
 await mkdir(root,{recursive:true});
 const outside=join(root,"other-ledger.jsonl");
 await writeFile(outside,JSON.stringify({event:"session-start",harness_run_id:runId,project_dir:"/wrong/repo"})+"\n");
 await rm(config.ledgerPath,{force:true});await symlink(outside,config.ledgerPath);
 try {assert.equal((await recordedRun(config,runId))?.found,false);} finally {await rm(config.ledgerPath);await rm(outside);}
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
test("task text recognizes only allowed fully qualified Windows drive and UNC previews",()=>{
 const driveRoot="C:\\Users\\Operator\\Vault";
 const driveArchive=win32.join(driveRoot,"archives");
 const driveConfig={...config,vaultRoot:driveRoot,artifactRoots:[driveArchive]};
 const drive=win32.join(driveArchive,"proof.md");
 assert.deepEqual(references(driveConfig,`[Proof](${drive})`).map(item=>item.path),[drive]);
 const uncRoot="\\\\host\\share\\Vault";
 const uncArchive=win32.join(uncRoot,"archives");
 const unc=win32.join(uncArchive,"proof.md");
 assert.deepEqual(references({...driveConfig,vaultRoot:uncRoot,artifactRoots:[uncArchive]},`Evidence: ${unc}`).map(item=>item.path),[unc]);
 for(const bad of [
  `${driveArchive}\\..\\outside\\proof.md`,
  `${uncArchive}\\..\\outside\\proof.md`,
  win32.join(driveArchive,".ssh","proof.md"),
  "C:archives\\proof.md","..\\archives\\proof.md","\\archives\\proof.md",
 ]) assert.deepEqual(references(driveConfig,`Evidence: ${bad}`),[]);
});
test("delimited spaces and vault-relative backslashes resolve only inside allowed roots",()=>{
 const vault="C:\\Users\\Jane Doe\\Projects\\Obsidian-Vault";
 const archive=win32.join(vault,"claude_workspace","machines","host","archives");
 const local={...config,vaultRoot:vault,artifactRoots:[archive]};
 const proof=win32.join(archive,"proof file.md");
 const relativeProof="claude_workspace\\machines\\host\\archives\\proof file.md";
 const uncRoot="\\\\host\\share\\Team Files";
 const uncProof=win32.join(uncRoot,"archives","proof file.md");
 assert.deepEqual(references(local,`[Proof](${proof})`).map(item=>item.path),[proof]);
 assert.deepEqual(references(local,`Proof: \`${proof}\``).map(item=>item.path),[proof]);
 assert.deepEqual(references(local,`<${proof}>`).map(item=>item.path),[proof]);
 assert.deepEqual(references(local,`[Relative](${relativeProof})`).map(item=>item.path),[proof]);
 assert.deepEqual(references(local,"Bare claude_workspace\\machines\\host\\archives\\proof.md").map(item=>item.path),[win32.join(archive,"proof.md")]);
 assert.deepEqual(references({...local,vaultRoot:uncRoot,artifactRoots:[win32.join(uncRoot,"archives")]},`[UNC](${uncProof})`).map(item=>item.path),[uncProof]);
 const posix=join(config.artifactRoots[0],"proof file.md");
 assert.deepEqual(references(config,`[POSIX](${posix})`).map(item=>item.path),[posix]);
 assert.deepEqual(references(config,`Bare ${join(config.artifactRoots[0],"proof.md")}`).map(item=>item.path),[join(config.artifactRoots[0],"proof.md")]);
 assert.deepEqual(references(local,`bare ${proof}`),[]);
 for(const bad of [
  "claude_workspace\\machines\\host\\archives\\..\\outside\\proof.md",
  "claude_workspace\\machines\\host\\archives\\.ssh\\proof.md",
  "..\\claude_workspace\\machines\\host\\archives\\proof.md",
 ]) assert.deepEqual(references(local,`[Bad](${bad})`),[]);
});
test("Markdown destinations retain fragments, titles and line suffixes without admitting unsafe paths",()=>{
 const posix=join(config.artifactRoots[0],"proof.md");
 const spaced=join(config.artifactRoots[0],"proof file.md");
 const vault="C:\\Users\\Jane Doe\\Projects\\Obsidian-Vault";
 const archive=win32.join(vault,"claude_workspace","machines","host","archives");
 const windows=win32.join(archive,"proof file.md");
 const local={...config,vaultRoot:vault,artifactRoots:[archive]};
 for(const text of [
  `[Proof](${posix}#L12)`, `[Proof](${posix}#L12 "Evidence")`, `[Proof](${posix}?raw)`, `[Proof](${posix} "Evidence")`,
  `[Proof](${posix}:12-14 "Evidence")`, `[Proof](${posix} (Evidence))`, `[Proof](<${spaced}> "Evidence")`,
  `[Proof](<${spaced}#L12>)`, `\`${spaced}:12\``, `\`cat ${posix}\``,
 ]) assert.deepEqual(references(config,text).map(item=>item.path),[text.includes("proof file")?spaced:posix],text);
 for(const text of [
  `[Proof](${windows}#L12)`, `[Proof](<${windows}> "Evidence")`,
  `[Proof](<${windows}:12-14> 'Evidence')`, `\`${windows}:12\``,
  `[Proof](claude_workspace\\machines\\host\\archives\\proof file.md "Evidence")`,
 ]) assert.deepEqual(references(local,text).map(item=>item.path),[windows],text);
 for(const text of [
  `[Bad](${join(config.artifactRoots[0],"..","outside","proof.md")} "Evidence")`,
  `[Bad](${join(config.artifactRoots[0],".ssh","proof.md")}#L12)`,
  `[Bad](<${join(config.artifactRoots[0],"proof file.md")} "missing closer")`,
 ]) assert.deepEqual(references(config,text),[],text);
});
test("rejected destinations never expose a supported filename prefix and literal code keeps hash",()=>{
 const archive=config.artifactRoots[0];
 const proof=join(archive,"proof.md"), numbered=join(archive,"review #1.md");
 for(const suffix of [".bak","/child","x"]) {
  for(const text of [`[Bad](${proof}${suffix})`,`<${proof}${suffix}>`,`\`${proof}${suffix}\``,`Bare ${proof}${suffix}`])
   assert.deepEqual(references(config,text),[],text);
 }
 for(const text of [`Bare ${proof}:12.bak`])
  assert.deepEqual(references(config,text),[],text);
 for(const text of [`Bare ${proof}?raw`,`Bare ${proof}#L12`])
  assert.deepEqual(references(config,text).map(item=>item.path),[proof],text);
 const literalHash=join(archive,"proof#1.md");
 assert.deepEqual(references(config,`Bare ${literalHash}`).map(item=>item.path),[literalHash]);
 assert.deepEqual(references(config,`Bare ${proof},`).map(item=>item.path),[proof]);
 for(const text of [`\`${numbered}\``,`<${numbered}>`])
  assert.deepEqual(references(config,text).map(item=>item.path),[numbered],text);
 assert.deepEqual(references(config,"",[numbered]).map(item=>item.path),[numbered]);
 for(const text of [`[Proof](${proof}?raw#L12 "Evidence")`,`[Proof](${proof}#L12)`])
  assert.deepEqual(references(config,text).map(item=>item.path),[proof],text);
 assert.deepEqual(references(config,`\`cat ${proof}\``).map(item=>item.path),[proof]);
 for(const text of [
  `[Bad](${join(archive,".ssh","proof.md")})`,
  `[Bad](<${join(archive,"..","outside","proof.md")}>)`,
  `[Bad](<${join(archive,"proof file.md")} "missing closer")`,
 ]) assert.deepEqual(references(config,text),[],text);
});
test("URL schemes never turn their slashes into local file references",()=>{
 const local={...config,vaultRoot:"/vault",artifactRoots:["/vault/archives"]};
 const proof="/vault/archives/proof.md";
 assert.deepEqual(references(local,`https://${proof.slice(1)}`),[]);
 assert.deepEqual(references(local,`http://${proof.slice(1)}`),[]);
 if(process.platform!=="win32") assert.deepEqual(references(local,`Bare ${proof}`).map(item=>item.path),[proof]);
 const nativeVault=resolve(root,"native-vault"),nativeProof=join(nativeVault,"archives","proof.md");
 assert.deepEqual(references({...config,vaultRoot:nativeVault,artifactRoots:[join(nativeVault,"archives")]},`Bare ${nativeProof}`).map(item=>item.path),[nativeProof]);
 const windows={...config,vaultRoot:"C:\\Vault",artifactRoots:["C:\\Vault\\archives"]};
 assert.deepEqual(references(windows,"C:\\Vault\\archives\\proof.md").map(item=>item.path),["C:\\Vault\\archives\\proof.md"]);
});
test("finite reference grammar preserves full literal tokens and bounded prose fallback",()=>{
 const archive=config.artifactRoots[0],proof=join(archive,"proof.md");
 const fullHash=join(archive,"proof.md#1.md"),spacedHash=join(archive,"review #1.md");
 const cases:[string,string[]][]=[
  [`<${proof}#L12>`,[proof]], [`Bare ${proof}#L12`,[proof]],
  [`Bare ${fullHash}`,[fullHash]], [`<${fullHash}>`,[fullHash]],
  [`\`${spacedHash}\``,[spacedHash]], [`\`${proof} (review notes)\``,[proof]],
  [`\`cat ${proof}\``,[proof]], [`Evidence: ${proof}:`,[proof]],
  [`[Proof](${proof}?raw#L12 "Evidence")`,[proof]],
  [`Bare ${proof}.bak`,[]], [`Bare ${proof}/child`,[]],
  [`\`${proof}.bak (review notes)\``,[]],
  [`[Bad](${proof}.bak)`,[]], [`<${proof}.bak>`,[]],
  [`<${join(archive,".ssh","proof.md")}>`,[]],
 ];
 for(const [text,expected] of cases) assert.deepEqual(references(config,text).map(item=>item.path),expected,text);
});
test("native, drive and UNC reference grammar matrix keeps exact file identity",()=>{
 const nativeVault=resolve(root,"matrix-vault");
 const roots=[
  {name:"native",vault:nativeVault,join},
  {name:"drive",vault:"C:\\Vault",join:win32.join},
  {name:"unc",vault:"\\\\host\\share\\Vault",join:win32.join},
 ];
 for(const {name,vault,join:joinPath} of roots){
  const archive=joinPath(vault,"archives"),proof=joinPath(archive,"proof.md");
  const hashName=joinPath(archive,"proof.md#1.md"),spaced=joinPath(archive,"review #1.md");
  const posixLiteral=name==="native" && process.platform!=="win32";
  const local={...config,vaultRoot:vault,artifactRoots:[archive]};
  const cases:[string,string[]][]=[
   [`Bare ${proof}`,[proof]], [`Bare ${proof}:12`,[proof]],
   [`Bare ${proof}?raw`,[proof]], [`Bare ${proof}#L12`,[proof]],
   [`Bare ${hashName}`,[hashName]], [`Bare ${hashName}#L12`,[hashName]],
   [`Bare ${proof}?download=copy.md`,[posixLiteral ? `${proof}?download=copy.md` : proof]],
   [`Bare ${hashName}?download=copy.md`,[posixLiteral ? `${hashName}?download=copy.md` : hashName]],
   [`Bare ${proof}?copy.md#L12`,[posixLiteral ? `${proof}?copy.md` : proof]],
   [`Bare ${proof}?copy.md?raw#L12`,[posixLiteral ? `${proof}?copy.md` : proof]],
   [`Bare ${proof}?raw#L12`,[proof]],
   [`\`${spaced}\``,[spaced]], [`\`${hashName}\``,[hashName]],
   [`\`${proof}#L12\``,[proof]], [`\`${hashName}#L12\``,[hashName]],
   [`\`${proof}:12\``,[proof]],
   [`\`${proof}?copy.md\``,[posixLiteral ? `${proof}?copy.md` : proof]],
   [`\`${proof}?copy.md#L12\``,[posixLiteral ? `${proof}?copy.md` : proof]],
   [`<${hashName}>`,[hashName]], [`<${hashName}#L12>`,[hashName]],
   [`<${proof}#L12>`,[proof]],
   [`<${proof}?download=copy.md>`,[posixLiteral ? `${proof}?download=copy.md` : proof]],
   [`<${proof}?copy.md#L12>`,[posixLiteral ? `${proof}?copy.md` : proof]],
   [`<${proof}?copy.md?raw#L12>`,[posixLiteral ? `${proof}?copy.md` : proof]],
   [`<${proof}?raw#L12>`,[proof]],
   [`[Proof](<${proof}#L12> "Evidence")`,[proof]],
   [`[Proof](${proof}?raw#L12 "Evidence")`,[proof]],
   [`[Proof](${proof}?download=copy.md)`,[proof]],
   [`\`cat ${proof}\``,[proof]], [`\`${proof} (review notes)\``,[proof]],
   [`\`review ${proof}\``,[proof]], [`\`${proof}: review notes\``,[proof]],
   [`Evidence: ${proof}:`,[proof]], [`Evidence: ${proof},`,[proof]],
   [`<${proof}>:`,[proof]],
   [`\`${proof}:\``,[]], [`<${proof}:>`,[]], [`[Bad](${proof}:)`,[]],
   [`Bare ${proof}.bak`,[]], [`Bare ${proof}/child`,[]],
   [`Bare ${proof}x`,[]], [`[Bad](${proof}.bak)`,[]],
   [`\`${proof}.bak (review notes)\``,[]],
   [`<${joinPath(archive,".ssh","proof.md")}>`,[]],
   [`<${joinPath(vault,"outside","proof.md")}>`,[]],
  ];
  for(const [text,expected] of cases)
   assert.deepEqual(references(local,text).map(item=>item.path),expected,`${name}: ${text}`);
 }
});
test("a trailing fragment follows the complete hash-bearing filename",()=>{
 const archive=config.artifactRoots[0],exact=join(archive,"proof.md#1.md");
 for(const text of [`Bare ${exact}#L12`,`<${exact}#L12>`])
  assert.deepEqual(references(config,text).map(item=>item.path),[exact],text);
});
test("Windows bare query values ending in md do not become filenames",()=>{
 const vault="C:\\Vault",proof="C:\\Vault\\archives\\proof.md";
 const local={...config,vaultRoot:vault,artifactRoots:["C:\\Vault\\archives"]};
 assert.deepEqual(references(local,`Bare ${proof}?download=copy.md`).map(item=>item.path),[proof]);
});
test("punctuation inside code and angle literal paths is not prose punctuation",()=>{
 const proof=join(config.artifactRoots[0],"proof.md");
 for(const text of [`\`${proof}:\``,`<${proof}:>`])
  assert.deepEqual(references(config,text),[],text);
});
test("code spans preserve complete literal names and recognize a trailing fragment",()=>{
 const archive=config.artifactRoots[0],proof=join(archive,"proof.md"),hashName=join(archive,"proof.md#1.md");
 assert.deepEqual(references(config,`\`${proof}#L12\``).map(item=>item.path),[proof]);
 assert.deepEqual(references(config,`\`${hashName}#L12\``).map(item=>item.path),[hashName]);
});
test("POSIX bare token keeps a complete literal question-mark filename",{skip:process.platform==="win32"},()=>{
 const exact=join(config.artifactRoots[0],"proof.md?copy.md");
 assert.deepEqual(references(config,`Bare ${exact}`).map(item=>item.path),[exact]);
});
test("POSIX angle token keeps a complete literal question-mark filename",{skip:process.platform==="win32"},()=>{
 const exact=join(config.artifactRoots[0],"proof.md?copy.md");
 assert.deepEqual(references(config,`<${exact}>`).map(item=>item.path),[exact]);
});
test("native Windows task reference reaches safe preview",{skip:process.platform!=="win32"},async()=>{
 const nativeRoot=join(root,"native Windows home"),nativeArchive=join(nativeRoot,"claude_workspace","machines","host","archives");
 const proof=join(nativeArchive,"proof file.md");
 await mkdir(nativeArchive,{recursive:true});await writeFile(proof,"native Windows evidence\n");
 const nativeConfig={...config,vaultRoot:nativeRoot,artifactRoots:[nativeArchive]};
 let nativeTask={...task,notes:`[Proof](${proof})`};
 const options={config:nativeConfig,run:async(args:string[])=>args[0]==="where"?{database_path:"C:\\machine\\beads.db"}:[nativeTask]};
 try {
  const detail=await getDetail(task.id,options);assert.equal(detail.references.length,1);
  const preview=await getArtifact(task.id,detail.references[0].id,options);
  assert.equal(preview.available,true);assert.equal(preview.text,"native Windows evidence\n");
  nativeTask={...task,notes:"[Relative](claude_workspace\\machines\\host\\archives\\proof file.md)"};
  const relativeDetail=await getDetail(task.id,options);assert.equal(relativeDetail.references[0]?.path,proof);
  assert.equal((await getArtifact(task.id,relativeDetail.references[0].id,options)).available,true);
 } finally {await rm(nativeRoot,{recursive:true,force:true});}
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
  const thirty=Array.from({length:30},(_,i)=>({path:join(artifactRoot,`source-${i}.ts`),sha256:hash(`source-${i}`)}));
  await writeLedger([{...receipt,source_files:thirty}]);assert.equal((await read()).readiness.state,"ready");
  await writeLedger([{...receipt,source_files:[...thirty,{path:join(artifactRoot,"source-30.ts"),sha256:hash("source-30")}] }]);assert.equal((await read()).readiness.state,"ambiguous");
  await writeLedger([receipt]);
  assert.ok(ready.requiredEvidence.every(item=>item.status==="present" && item.referenceId));
  assert.deepEqual(new Set(ready.references.map(item=>item.path)),new Set([artifactPath,reviewPath]));
  for (const malformed of [
   {...receipt,source_files:undefined},
   {...receipt,source_files:"not a list"},
   {...receipt,source_files:[{path:artifactPath,sha256:"bad"}]},
   {...receipt,source_files:[{path:"x".repeat(4097),sha256:hash("source")}]},
   {...receipt,task_id:"x".repeat(201)},
   {...receipt,required:[{...required[0],path:"x".repeat(4097)},required[1]]},
  ]) {
   await writeLedger([malformed]);
   const detail=await read();assert.equal(detail.available,true);assert.equal(detail.readiness.state,"ambiguous");
  }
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
