import type { CheckoutOperations, Command } from "../application/index.js";
import type { RepositoryCheckout } from "../domain/index.js";
import { EnvironmentError } from "../domain/index.js";

/** Runs inside isolated compute under its non-root user, never on controller/SSH host. */
export const checkoutScript = String.raw`
const fs=require('node:fs/promises'),path=require('node:path'),{execFile}=require('node:child_process'),{promisify}=require('node:util');
let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{input+=chunk;if(input.length>1048576)process.exit(2)});
process.stdin.on('end',async()=>{try{
 const p=JSON.parse(input),c=p.checkout;
 const identity=p.identity;
 if(!identity||!/^[A-Za-z0-9-]+\[bot\]$/.test(identity.name)||!/^[1-9]\d*\+/.test(identity.email)||identity.email!==identity.email.split('+')[0]+'+'+identity.name+'@users.noreply.github.com')throw Error('App identity');
 if(!/^repos\/[A-Za-z0-9_.-]+-[a-f0-9]{16}$/.test(c.directory)||!/^overlord\/work-[a-f0-9]+-[a-f0-9]+$/.test(c.branch)||!c.ref||c.ref.startsWith('-')||/[\r\n\0]/.test(c.ref))throw Error('invalid');
 const root=await fs.realpath(p.root);
 const parent=path.join(root,'repos');await fs.mkdir(parent,{recursive:true,mode:448});if((await fs.lstat(parent)).isSymbolicLink()||await fs.realpath(parent)!==parent)throw Error('path');
 const target=path.join(root,c.directory);if(path.dirname(target)!==parent)throw Error('path');
 const exists=async f=>{try{await fs.lstat(f);return true}catch(e){if(e.code==='ENOENT')return false;throw e}};
 let remote;
 if(p.allowLocal && path.isAbsolute(c.repository))remote=null;
 else{remote=new URL(c.repository);if(remote.protocol!=='https:'||remote.hostname!=='github.com'||remote.username||remote.password||remote.search||remote.hash)throw Error('repository');}
 const env={...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',GIT_ASKPASS:'/bin/false',GIT_TRACE:'0',GIT_CURL_VERBOSE:'0',GIT_TRACE_CURL:'0',REPO_TOKEN:p.token||'',REPO_CREDENTIAL_PATH:remote?remote.pathname.slice(1):''};
 delete env.GH_TOKEN;
 Object.assign(env,{GIT_AUTHOR_NAME:identity.name,GIT_AUTHOR_EMAIL:identity.email,GIT_COMMITTER_NAME:identity.name,GIT_COMMITTER_EMAIL:identity.email,GIT_NO_REPLACE_OBJECTS:'1',GIT_GRAFT_FILE:'/dev/null'});
 const flags=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never','-c','protocol.file.allow='+(p.allowLocal?'always':'never'),'-c','credential.helper=','-c','credential.useHttpPath=true'];
 if(p.token)flags.push('-c','credential.helper=!f() { protocol=; host=; repo=; while IFS="=" read -r key value; do case "$key" in protocol) protocol="$value" ;; host) host="$value" ;; path) repo="$value" ;; esac; done; if [ "$protocol" = https ] && [ "$host" = github.com ] && { [ "$repo" = "$REPO_CREDENTIAL_PATH" ] || [ "$repo.git" = "$REPO_CREDENTIAL_PATH" ]; }; then printf "username=x-access-token\\npassword=%s\\n" "$REPO_TOKEN"; fi; }; f');
 const git=async args=>(await promisify(execFile)('git',[...flags,...args],{env,maxBuffer:65536,timeout:110000})).stdout.trim();
 const safe=async folder=>{if((await fs.lstat(folder)).isSymbolicLink()||await fs.realpath(folder)!==folder||(await fs.lstat(path.join(folder,'.git'))).isSymbolicLink()||!(await fs.lstat(path.join(folder,'.git'))).isDirectory())throw Error('checkout');for(const file of ['config','HEAD'])if((await fs.lstat(path.join(folder,'.git',file))).isSymbolicLink())throw Error('git metadata');};
 if(p.op==='checkout'&&!await exists(target)){
   const temp=path.join(parent,'.clone-'+require('node:crypto').randomUUID());
   try{
    try{await git(['clone','--no-hardlinks','--no-recurse-submodules','--branch',c.ref,'--',c.repository,temp]);}
    catch(error){if(/Remote branch .* not found|couldn't find remote ref/.test(String(error.stderr||''))){console.error('Checkout base ref does not exist; omit ref to use repository default');process.exitCode=5;return;}throw error;}
    await git(['-C',temp,'checkout','-b',c.branch]);await git(['-C',temp,'update-ref','refs/overlord/base','HEAD']);await fs.rename(temp,target);}
   finally{if(path.dirname(temp)!==parent)throw Error('temp');await fs.rm(temp,{recursive:true,force:true});}
 }
 await safe(target);const args=['-c','safe.directory='+target,'-C',target];
 if(await git([...args,'remote','get-url','origin'])!==c.repository||await git([...args,'branch','--show-current'])!==c.branch)throw Error('identity');
 await git([...args,'config','user.name',identity.name]);await git([...args,'config','user.email',identity.email]);
 const initialHead=c.initialHead||await git([...args,'rev-parse','refs/overlord/base']);
 if(!/^[a-f0-9]{40,64}$/.test(initialHead))throw Error('base');
 if(p.op==='checkout'&&!c.initialHead){
   let originalBase;try{originalBase=await git([...args,'rev-parse','--verify','refs/heads/'+c.ref]);}catch{}
   if(originalBase!==initialHead){console.error('Existing checkout base differs; files preserved');process.exitCode=6;return;}
 }
 if(p.op==='worktree'||p.op==='integrate'){
   if(!/^[a-f0-9]{16}$/.test(p.task||''))throw Error('task');
   const tbranch=c.branch.replace('overlord/work-','overlord/task-')+'-'+p.task,tparent=path.join(root,'tasks',p.task),wt=path.join(tparent,path.basename(c.directory));
   const branchExists=async()=>{try{await git([...args,'rev-parse','--verify','refs/heads/'+tbranch]);return true}catch{return false}};
   if(p.op==='worktree'){
     await fs.mkdir(tparent,{recursive:true,mode:448});if((await fs.lstat(tparent)).isSymbolicLink()||await fs.realpath(tparent)!==tparent)throw Error('path');
     const backup=tbranch+'-attempt-';
     if(p.fresh&&(await exists(wt)||await branchExists())){
       let head;
       if(await exists(wt)){
         await git(['-C',wt,'add','-A']);
         try{await git(['-C',wt,'diff','--cached','--quiet'])}catch{await git(['-C',wt,'commit','--no-verify','-m','Uncommitted changes of an earlier attempt'])}
         head=await git(['-C',wt,'rev-parse','HEAD']);
       }else head=await git([...args,'rev-parse','refs/heads/'+tbranch]);
       try{await git([...args,'merge-base','--is-ancestor',head,'HEAD'])}
       catch{let n=1;while(true){try{await git([...args,'rev-parse','--verify','refs/heads/'+backup+n]);n++}catch{break}}await git([...args,'branch',backup+n,head]);}
       if(await exists(wt))await git([...args,'worktree','remove','--force','--',wt]);else await git([...args,'worktree','prune']);
       if(await branchExists())await git([...args,'branch','-D',tbranch]);
     }
     if(!await exists(wt)){
       if(await branchExists())await git([...args,'worktree','add','--',wt,tbranch]);
       else await git([...args,'worktree','add','-b',tbranch,'--',wt,'HEAD']);
     }
     let previousBranch;if(p.fresh)for(let n=1;;n++){try{await git([...args,'rev-parse','--verify','refs/heads/'+backup+n]);previousBranch=backup+n}catch{break}}
     console.log(JSON.stringify({directory:'tasks/'+p.task+'/'+path.basename(c.directory),branch:tbranch,base:await git([...args,'merge-base',tbranch,'HEAD']),previousBranch}));
   }else{
     if(!await branchExists()){console.log(JSON.stringify({status:'merged',head:await git([...args,'rev-parse','HEAD'])}));return;}
     const done=async(files=[])=>{if(await exists(wt))await git([...args,'worktree','remove','--force','--',wt]);await git([...args,'branch','-D',tbranch]);console.log(JSON.stringify({status:'merged',head:await git([...args,'rev-parse','HEAD']),...(files.length&&{files})}))};
     if(await exists(wt)&&await git(['-C',wt,'status','--porcelain'])){console.log(JSON.stringify({status:'conflict',paths:[],reason:'The Task left uncommitted changes in its worktree'}));return;}
     if(await git([...args,'status','--porcelain'])){console.log(JSON.stringify({status:'conflict',paths:[],reason:'The Work checkout has uncommitted changes'}));return;}
     try{await git([...args,'merge-base','--is-ancestor',tbranch,'HEAD']);await done();return}catch{}
     let files=[];try{const base=await git([...args,'merge-base','HEAD',tbranch]);files=(await git([...args,'-c','core.quotePath=false','diff','--name-only',base,tbranch])).split('\\n').filter(Boolean).slice(0,200)}catch{}
     try{await git([...args,'merge','--no-ff','--no-edit','-m','Integrate task '+p.task,'--',tbranch])}
     catch{const paths=(await git([...args,'diff','--name-only','--diff-filter=U'])).split('\n').filter(Boolean);await git([...args,'merge','--abort']);console.log(JSON.stringify({status:'conflict',paths}));return}
     await done(files);
   }
   return;
 }
 if(p.op==='published'){
   if(!p.allowLocal&&!p.token)throw Error('credential');
   if(await git([...args,'status','--porcelain']))throw Error('Commit changes before pushing');
   const head=await git([...args,'rev-parse','HEAD']);
   if(await git([...args,'rev-parse','--is-shallow-repository'])!=='false')throw Error('shallow');
   await git([...args,'merge-base','--is-ancestor',initialHead,head]);
   await git([...args,'fetch','--no-tags','--',c.repository,c.ref]);
   const upstreamHead=await git([...args,'rev-parse','FETCH_HEAD']);
   const commits=await git([...args,'log','--format=%an%x09%ae%x09%cn%x09%ce',head,'^'+initialHead,'^'+upstreamHead]);
   const expected=[identity.name,identity.email,identity.name,identity.email].join('\t');
   if(commits&&commits.split('\n').some(line=>line.replace(/\r$/,'')!==expected)){console.error('Push rejected: every new commit must use GitHub App bot as author and committer');process.exitCode=3;return;}
   const remoteHead=(await git([...args,'ls-remote','--',c.repository,'refs/heads/'+c.branch])).split(/\s/)[0];
   if(remoteHead!==head){console.error('Branch not published');process.exitCode=4;return;}
   console.log(JSON.stringify({head}));
 }else console.log(JSON.stringify({initialHead}));
 }catch{console.error('Checkout/push failed: verify selected repository, branch, committed files and access');process.exitCode=2;}});
`;
export class GitCheckouts implements CheckoutOperations {
  constructor(
    private readonly execute: (
      executionId: string,
      command: Command,
      signal: AbortSignal,
    ) => Promise<{ exitCode: number; output: string }>,
    private readonly credentials: (
      repository: string,
    ) => Promise<{ token: string; gitIdentity?: { name: string; email: string } } | null>,
    private readonly allowLocal = false,
  ) {}
  checkout(executionId: string, checkout: RepositoryCheckout, signal: AbortSignal) {
    return this.invoke<{ initialHead: string }>("checkout", executionId, checkout, signal);
  }
  /** Confirms the native-pushed branch equals local HEAD and every new commit is by the App bot. */
  published(executionId: string, checkout: RepositoryCheckout, signal: AbortSignal) {
    return this.invoke<{ head: string }>("published", executionId, checkout, signal);
  }
  /**
   * Creates (or reuses) the Task's worktree of a Work checkout, on its own branch cut from the Work branch. With
   * `fresh`, changes not in the Work branch are first saved on `previousBranch` and the worktree is made anew.
   */
  worktree(
    executionId: string,
    checkout: RepositoryCheckout,
    task: string,
    signal: AbortSignal,
    fresh = false,
  ) {
    return this.invoke<{
      directory: string;
      branch: string;
      base: string;
      previousBranch?: string;
    }>("worktree", executionId, checkout, signal, task, fresh);
  }
  /** Merges the Task branch into the Work branch (no fast-forward, never rebase); aborts and reports paths on conflict. */
  integrate(executionId: string, checkout: RepositoryCheckout, task: string, signal: AbortSignal) {
    return this.invoke<
      | { status: "merged"; head: string; files?: string[] }
      | { status: "conflict"; paths: string[]; reason?: string }
    >("integrate", executionId, checkout, signal, task);
  }
  private async invoke<T>(
    op: string,
    executionId: string,
    checkout: RepositoryCheckout,
    signal: AbortSignal,
    task?: string,
    fresh?: boolean,
  ): Promise<T> {
    const credential = await this.credentials(checkout.repository);
    if (!credential?.gitIdentity)
      throw new EnvironmentError("policy_denied", "GitHub App commit identity unavailable");
    const result = await this.execute(
      executionId,
      {
        executable: "node",
        args: ["-e", checkoutScript],
        cwd: "/workspace",
        environment: {},
        input: JSON.stringify({
          op,
          root: "/workspace",
          checkout,
          task,
          fresh,
          token: credential?.token,
          identity: credential?.gitIdentity,
          allowLocal: this.allowLocal,
        }),
      },
      signal,
    );
    if (result.exitCode === 3)
      throw new EnvironmentError(
        "policy_denied",
        "Publication rejected: the author and committer of every new commit must be the GitHub App bot",
      );
    if (result.exitCode === 4)
      throw new EnvironmentError(
        "conflict",
        "Branch not published: the current commit does not match the remote branch. Run git push origin HEAD:refs/heads/<assigned branch> without force-push and try again.",
      );
    if (result.exitCode === 5)
      throw new EnvironmentError(
        "policy_denied",
        "Checkout base branch does not exist: ref must name an existing upstream branch. Omit ref to use the default; create a new branch after checkout with native Git.",
      );
    if (result.exitCode === 6)
      throw new EnvironmentError(
        "conflict",
        "Existing checkout uses a different base: files preserved. Restore the original ref or use native Git to recover changes.",
      );
    if (result.exitCode !== 0)
      throw new EnvironmentError(
        "infrastructure",
        "Checkout/push failed: verify access, branch and committed files",
      );
    try {
      return JSON.parse(result.output.trim()) as T;
    } catch {
      throw new EnvironmentError("infrastructure", "Invalid checkout response");
    }
  }
}
