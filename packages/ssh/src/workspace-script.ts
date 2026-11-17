/** Trusted remote filesystem worker. Repositories are handled inside compute, not SSH host. */
export const remoteWorkspaceScript = String.raw`
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto'),{spawn}=require('node:child_process');
let raw='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{raw+=chunk;if(raw.length>1048576)process.exit(72)});
process.stdin.on('end',async()=>{
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),120000);
 process.on('SIGTERM',()=>controller.abort());process.on('SIGHUP',()=>controller.abort());
 const fail=()=>{clearTimeout(timer);console.error('Remote workspace operation failed');process.exitCode=72;};
 try{
 const p=JSON.parse(raw);
 if(!path.isAbsolute(p.root)||p.root==='/'||!/^[a-f0-9]{64}$/.test(p.key)||crypto.createHash('sha256').update(p.workId).digest('hex')!==p.key)throw Error('identity');
 const exists=async file=>{try{await fs.lstat(file);return true}catch(e){if(e.code==='ENOENT')return false;throw e}};
 const checked=async(dir,create=false)=>{if(create)await fs.mkdir(dir,{recursive:true,mode:448});if(!await exists(dir))return false;if((await fs.lstat(dir)).isSymbolicLink()||await fs.realpath(dir)!==dir)throw Error('path');return true;};
 await checked(p.root,true);
 if(!p.locked){const locks=path.join(p.root,'locks');await checked(locks,true);const file=path.join(locks,p.key+'.lock');if(await exists(file)&&(await fs.lstat(file)).isSymbolicLink())throw Error('lock');const child=spawn('flock',['-n','-E','73','-F',file,'node','-e',p.worker],{stdio:['pipe','inherit','inherit'],signal:controller.signal});child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify({...p,locked:true,worker:undefined}));child.on('error',fail);child.on('close',code=>{clearTimeout(timer);process.exitCode=code??72});return;}
 const active=path.join(p.root,'workspaces'),archives=path.join(p.root,'archives');await checked(active,true);await checked(archives,true);
 const dir=path.join(active,p.key),archived=path.join(archives,p.key),location=path.join(dir,'files');
 if(p.workspace&&(p.workspace.id!==p.key||p.workspace.workId!==p.workId||p.workspace.location!==location||(p.workspace.artifactRef&&p.workspace.artifactRef!==archived)))throw Error('workspace');
 const verify=async folder=>{await checked(folder);const file=path.join(folder,'workspace.json');if((await fs.lstat(file)).isSymbolicLink())throw Error('manifest');const m=JSON.parse(await fs.readFile(file,'utf8'));if(m.workId!==p.workId||(p.definition&&JSON.stringify(m.definition)!==JSON.stringify(p.definition))||(p.workspace&&m.definition.id!==p.workspace.definitionId))throw Error('owner');await checked(path.join(folder,'files'));return m;};
 let hasDir=await checked(dir),hasArchive=await checked(archived);if(hasDir&&hasArchive)throw Error('ambiguous');
 const descriptor=arch=>({...p.workspace,id:p.key,workId:p.workId,definitionId:p.definition?.id??p.workspace.definitionId,location,state:arch?'archived':'ready',artifactRef:arch?archived:null});
 if(p.op==='archive'){await verify(hasDir?dir:archived);if(hasDir)await fs.rename(dir,archived);console.log(JSON.stringify(descriptor(true)));}
 else if(p.op==='finalize'){await verify(hasArchive?archived:dir);console.log(JSON.stringify(descriptor(hasArchive)));}
 else{
  if(hasArchive){await verify(archived);await fs.rename(archived,dir);hasDir=true;}
  if(!hasDir&&p.op==='materialize'){await checked(dir,true);await checked(location,true);if(process.getuid()===0){if(!/^[1-9]\d*:\d+$/.test(p.user))throw Error('user');const[uid,gid]=p.user.split(':').map(Number);await fs.chown(location,uid,gid);}await fs.writeFile(path.join(dir,'workspace.json'),JSON.stringify({workId:p.workId,definition:p.definition}),{flag:'wx',mode:384});}
  await verify(dir);console.log(JSON.stringify(p.op==='mount'?{location}:descriptor(false)));
 }
 clearTimeout(timer);
 }catch{fail();}
});
`;
