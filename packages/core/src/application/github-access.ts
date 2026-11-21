/** Installed into ephemeral runtime home. No App key or installation token is persisted. */
export const githubAccessScript = String.raw`
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const normalize=value=>{
 value=value.replace(/^git@github.com:/,'https://github.com/');
 if(value.startsWith('https://')){const u=new URL(value);if(u.hostname!=='github.com'||u.username||u.password)throw Error('GitHub repository required');value=u.pathname.slice(1);}
 value=value.replace(/\.git$/,'').replace(/\/$/,'');
 if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value))throw Error('Use owner/repository');return value;
};
const credential=async repository=>{
 const r=await fetch(process.env.OVERLORD_GITHUB_CREDENTIALS_URL,{method:'POST',headers:{authorization:'Bearer '+process.env.OVERLORD_REPOSITORY_TOOLS_TOKEN,'content-type':'application/json'},body:JSON.stringify({repository:normalize(repository)}),signal:AbortSignal.timeout(30000)});
 if(!r.ok)throw Error('GitHub App credential unavailable ('+r.status+'); attach repository with checkout_repository and check execution permissions');
 const value=await r.json();if(typeof value.token!=='string'||!value.token||value.expiresAt<=Date.now())throw Error('Invalid GitHub App credential');return value.token;
};
(async()=>{
 const args=process.argv.slice(2);
 if(args[0]==='credential'){
  if(args[1]!=='get')return;
  let text='';for await(const chunk of process.stdin)text+=chunk;
  const fields=Object.fromEntries(text.split('\n').filter(Boolean).map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
  if(fields.protocol!=='https'||fields.host!=='github.com'||!fields.path)return;
  console.log('username=x-access-token\npassword='+await credential(fields.path)+'\n');return;
 }
 let repository=process.env.GH_REPO;
 for(let i=0;i<args.length;i++){
  if(args[i]==='-R'||args[i]==='--repo')repository=args[i+1];
  if(args[i].startsWith('--repo='))repository=args[i].slice(7);
  const api=/^(?:https:\/\/api.github.com\/)?\/?repos\/([^/]+\/[^/?]+)/.exec(args[i]);if(args[0]==='api'&&api)repository=api[1];
 }
 if(!repository){try{repository=cp.execFileSync('git',['remote','get-url','origin'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}catch{throw Error('Run gh inside a checkout or set GH_REPO=owner/repository');}}
 const token=await credential(repository);
 const binary=['/usr/local/lib/gh/gh',...(process.env.PATH||'').split(path.delimiter).map(folder=>path.join(folder,'gh'))].find(file=>path.resolve(file)!==path.join(__dirname,'bin','gh')&&fs.existsSync(file));
 if(!binary)throw Error('Environment image does not provide GitHub CLI');
 const child=cp.spawn(binary,args,{stdio:'inherit',env:{...process.env,OVERLORD_GITHUB_ACCESS:'',GH_TOKEN:token,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'}});
 child.on('error',()=>{console.error('GitHub CLI failed');process.exitCode=1;});
 child.on('exit',code=>{process.exitCode=code??1;});
})().catch(error=>{console.error(error.message);process.exitCode=1;});
`;
