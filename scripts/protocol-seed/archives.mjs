#!/usr/bin/env node
/* global process, console */
/**
 * Archive download for the fixed protocol lock. Depends on the lock file only (no catalogue, no
 * workspace sources), so the image build can cache the download until the lock itself changes.
 * Catalogue pin checks and seed packaging stay in scripts/prepare-protocol-seed.mjs.
 */
import { createHash } from 'node:crypto';
import { readFile, mkdir, rename } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Every non-root lock entry as one archive, named like `npm pack` output. */
export function lockedArchives(lock) {
  const packages = new Map();
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (path === '') continue;
    const name = entry.name ?? path.slice(path.lastIndexOf('node_modules/') + 13);
    if (entry.link || entry.dev || !entry.version || !entry.integrity || !entry.resolved) {
      throw new Error(`Incomplete protocol lock entry: ${path}`);
    }
    const key = `${name}@${entry.version}`;
    const previous = packages.get(key);
    if (previous && previous.integrity !== entry.integrity) throw new Error(`Conflicting lock integrity: ${key}`);
    packages.set(key, {module:name,version:entry.version,integrity:entry.integrity,url:entry.resolved,
      file:`${name.replace(/^@/,'').replaceAll('/','-')}-${entry.version}.tgz`});
  }
  return [...packages.values()].sort((a,b) => `${a.module}@${a.version}`.localeCompare(`${b.module}@${b.version}`));
}

const matches = (bytes, integrity) => {
  const first=integrity.trim().split(/\s+/)[0],dash=first.indexOf('-');
  return createHash(first.slice(0,dash)).update(bytes).digest('base64')===first.slice(dash+1);
};

/** Downloads missing or mismatching archives into `directory`; archives already matching their integrity are kept. */
export async function prefetch(packages, directory) {
  await mkdir(directory,{recursive:true});
  let next=0, reused=0, downloaded=0;
  const worker=async()=>{
    while(next<packages.length) {
      const pkg=packages[next++],file=join(directory,pkg.file);
      try {if(matches(await readFile(file),pkg.integrity)){reused++;continue;}}catch { /* absent cached archive */ }
      let lastError;
      for(let attempt=0;attempt<3;attempt++) {
        try {
          const temp=`${file}.part-${process.pid}`;
          // Keep the existing curl proxy behavior on all supported Node versions.
          await new Promise((resolve,reject)=>{
            const child=spawn('curl',['-fsSL','--max-time','60','--output',temp,'--',pkg.url],{stdio:'ignore'});
            child.once('error',reject);
            child.once('exit',(code)=>code===0?resolve():reject(new Error(`curl exited ${code}`)));
          });
          const bytes=await readFile(temp);
          if(!matches(bytes,pkg.integrity))throw new Error('integrity mismatch');
          await rename(temp,file);downloaded++;
          lastError=undefined;break;
        }catch(error){lastError=error;}
      }
      if(lastError)throw new Error(`Protocol download failed: ${pkg.module}@${pkg.version}: ${lastError.message}`);
    }
  };
  const workers=await Promise.allSettled(Array.from({length:6},worker));
  const failed=workers.find((result)=>result.status==='rejected');
  if(failed)throw failed.reason;
  console.log(`Protocol archives: reused ${reused}, downloaded ${downloaded}`);
}

async function main() {
  const args = process.argv.slice(2);
  let lockFile = join(root,'scripts/protocol-seed/package-lock.json');
  let cache = join(root,'dist-nodes/.protocol-cache');
  for (let i=0;i<args.length;i+=1) {
    if (args[i] === '--lock' && args[i+1]) lockFile = resolve(args[++i]);
    else if (args[i] === '--cache' && args[i+1]) cache = resolve(args[++i]);
    else throw new Error('Usage: node scripts/protocol-seed/archives.mjs [--lock package-lock.json] [--cache dir]');
  }
  await prefetch(lockedArchives(JSON.parse(await readFile(lockFile,'utf8'))), cache);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode=1; });
}
