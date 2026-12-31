import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import type { KnowledgeStore } from "./store.js";

interface Batch {
  drafts: string[];
  revisions: {page_id:string;revision:number}[];
  jobs: string[];
}

function syncDirectory(path:string) {
  const directory = openSync(path,"r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function windowsArchiveCommand(script:string, variables:Record<string,string>) {
  execFileSync(join(process.env.SystemRoot!,"System32","WindowsPowerShell","v1.0","powershell.exe"),
    ["-NoProfile","-NonInteractive","-Command",script],{windowsHide:true,timeout:15000,stdio:"ignore",
      env:{...process.env,PSModulePath:join(process.env.SystemRoot!,"System32","WindowsPowerShell","v1.0","Modules"),...variables}});
}

function publishArchive(part:string,file:string) {
  if (process.platform!=="win32") {
    renameSync(part,file);
    return;
  }
  // Node's rename does not request MOVEFILE_WRITE_THROUGH (0x8).
  windowsArchiveCommand(`
    $ErrorActionPreference = 'Stop'
    Add-Type -Namespace WikiArchive -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, SetLastError=true)]
public static extern bool MoveFileEx(string source, string destination, uint flags);
'@
    if (![WikiArchive.Native]::MoveFileEx($env:RELAY_ARCHIVE_PART,$env:RELAY_ARCHIVE_FILE,8)) {
      throw 'Wiki archive publication failed'
    }
  `,{RELAY_ARCHIVE_PART:part,RELAY_ARCHIVE_FILE:file});
}

// Windows ignores POSIX mode bits. Restrict a new, empty directory to the
// service identity, then verify its inheritable ACL on every run. Do not
// change permissions on an existing directory.
function privateDirectory(store:KnowledgeStore,dir:string) {
  const created = mkdirSync(dir,{recursive:true,mode:0o700});
  const info = lstatSync(dir);
  if (!info.isDirectory()) throw Error("Unsafe Wiki archive directory");
  if (process.platform==="win32") {
    const script = `
      $ErrorActionPreference = 'Stop'
      $path = $env:RELAY_ARCHIVE_DIRECTORY
      $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
      $flags = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
      if ($env:RELAY_ARCHIVE_NEW -eq '1') {
        $acl = [System.Security.AccessControl.DirectorySecurity]::new()
        $acl.SetOwner($sid)
        $acl.SetAccessRuleProtection($true,$false)
        $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl',$flags,'None','Allow'))
        [System.IO.Directory]::SetAccessControl($path,$acl)
      }
      $acl = [System.IO.Directory]::GetAccessControl($path)
      $rules = $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])
      if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $sid -or
          !$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
          $rules[0].AccessControlType -ne 'Allow' -or $rules[0].InheritanceFlags -ne $flags -or
          $rules[0].PropagationFlags -ne 'None') { throw 'Unprotected Wiki archive' }
    `;
    windowsArchiveCommand(script,{RELAY_ARCHIVE_DIRECTORY:dir,RELAY_ARCHIVE_NEW:created?"1":"0"});
  } else {
    if ((info.mode & 0o077) || info.uid!==process.getuid?.()) throw Error("Unsafe Wiki archive permissions");
    syncDirectory(dirname(dir));
  }
  // The audit insert commits atomically with removal. Reconcile only our
  // own stale staging files, never an unmarked archive or a live worker.
  const committed=store.db.prepare("SELECT 1 FROM knowledge_audit WHERE entity_type='wiki_retention' AND entity_id=? AND action='wiki.retention.run' LIMIT 1");
  for (const item of readdirSync(dir,{withFileTypes:true})) {
    const match=/^([a-f0-9-]{36}\.json\.gz)\.(?:part|pending-([1-9]\d{0,9}))$/.exec(item.name);
    if (!item.isFile() || !match) continue;
    const path=join(dir,item.name);
    if (Date.now()-lstatSync(path).mtimeMs<=86_400_000) continue;
    if (match[2]) {
      try { process.kill(Number(match[2]),0); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code!=="ESRCH") continue; }
      if (committed.get(match[1])) {
        removeIfPresent(path);
        continue;
      }
    } else if (committed.get(match[1])) continue;
    // A restored DB can lack the original commit. Isolate stale staging
    // metadata for operator review, keeping every published archive intact.
    renameSync(path,path+".unconfirmed");
  }
}

export class WikiArchiveError extends Error {}

// Keep the cause local. The worker sends only a fixed category over IPC.
function archiveOperation<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof WikiArchiveError || String((error as NodeJS.ErrnoException)?.code).startsWith("SQLITE_")) throw error;
    throw new WikiArchiveError("Wiki archive failed", {cause: error});
  }
}

// A crash after the final batch can leave recovery markers even if no
// further rows expire. Do not create an archive directory for an empty run.
export function reconcileWikiArchives(store:KnowledgeStore) {
  return archiveOperation(() => reconcile(store));
}

function reconcile(store:KnowledgeStore) {
  if (!store.db.name || store.db.memory) return;
  const dir=store.db.name+".wiki-archives";
  if (lstatSync(dir,{throwIfNoEntry:false})) privateDirectory(store,dir);
}

function removeIfPresent(path:string) {
  try { unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
}

// Archive only the rows being retired. A full DB backup per batch would
// repeatedly copy all original documents, vector indexes and image blobs.
export function archiveWikiRows(store: KnowledgeStore, batch: Batch) {
  return archiveOperation(() => archiveRows(store, batch));
}

function archiveRows(store: KnowledgeStore, batch: Batch) {
  const db = store.db;
  if (!db.inTransaction || !db.name || db.memory) throw Error("Wiki archive needs a file-backed database snapshot");
  const pages = "SELECT value FROM json_each(@pages)";
  const revisions = `page_id IN (${pages}) OR (page_id,revision) IN
    (SELECT json_extract(value,'$.page_id'),json_extract(value,'$.revision') FROM json_each(@revisions))`;
  const tables = [
    ["knowledge_wiki_pages", `id IN (${pages})`],
    ["knowledge_wiki_page_revisions", revisions],
    ["knowledge_wiki_article_revisions", revisions],
    ["knowledge_wiki_revision_sources", revisions],
    ["knowledge_wiki_sections", `page_id IN (${pages})`],
    ["knowledge_wiki_section_citations", `section_id IN (SELECT id FROM knowledge_wiki_sections WHERE page_id IN (${pages}))`],
    ["knowledge_wiki_directory_assignments", `page_id IN (${pages})`],
    ["knowledge_wiki_generation_state", `generated_page_id IN (${pages})`],
    ["knowledge_ingest_jobs", "id IN (SELECT value FROM json_each(@jobs))"],
  ];
  const args = {pages:JSON.stringify(batch.drafts),revisions:JSON.stringify(batch.revisions),jobs:JSON.stringify(batch.jobs)};
  const counts = new Map<string,number>();
  const dir = db.name+".wiki-archives";
  privateDirectory(store,dir);
  const name = randomUUID()+".json.gz";
  const file = join(dir,name);
  const part = file+".part";
  const marker = file+".pending-"+process.pid;
  let published = false;
  const discard = () => {
    removeIfPresent(published ? file : part);
    removeIfPresent(marker);
  };
  const fd = openSync(part,"wx+",0o600);
  try {
    try {
      // A single job can include thousands of topics. Use concatenated
      // gzip members so memory is bounded by a block or the largest row.
      let pending = '{"format":1,"rows":{';
      let offset = 0;
      const flush = () => {
        const raw = Buffer.from(pending);
        const compressed = gzipSync(raw);
        writeFileSync(fd,compressed);
        const check = Buffer.alloc(compressed.length);
        if (readSync(fd,check,0,check.length,offset)!==check.length || !gunzipSync(check).equals(raw))
          throw Error("Wiki archive verification failed");
        offset += compressed.length;
        pending = "";
      };
      for (const [table,where] of tables) {
        pending += (counts.size ? "," : "") + JSON.stringify(table) + ":[";
        let count = 0;
        for (const row of db.prepare(`SELECT * FROM ${table} WHERE ${where}`).iterate(args)) {
          pending += (count++ ? "," : "") + JSON.stringify(row);
          if (pending.length >= 512*1024) flush();
        }
        pending += "]";
        counts.set(table,count);
      }
      pending += "}}";
      flush();
      fsyncSync(fd);
    } finally { closeSync(fd); }
    writeFileSync(marker,name,{mode:0o600,flag:"wx",flush:true});
    if (process.platform!=="win32") syncDirectory(dir);
    publishArchive(part,file);
    published = true;
    if (process.platform!=="win32") syncDirectory(dir);
  } catch (error) {
    discard();
    throw error;
  }
  return {name,discard,committed() {
    try { removeIfPresent(marker); } catch { /* Recover using the audit on the next run. */ }
  },removeRows() {
    // Reverse dependency order. Read refs and navigation epochs are maintained
    // by the same triggers as normal edits, and are never restored from a file.
    for (const [table,where] of tables.reverse()) {
      if (!counts.get(table)) continue;
      const deleted = db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(args);
      if (deleted.changes !== counts.get(table)) throw Error("Wiki archive does not match the deletion");
    }
  }};
}
