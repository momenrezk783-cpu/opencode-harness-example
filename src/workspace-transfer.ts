type Metadata = {isSymbolicLink:boolean;isDirectory:boolean;isFile:boolean;size:number};
type WorkspaceFs = {lstat(path:string):Promise<Metadata>;readFile(path:string):Promise<ReadableStream<Uint8Array>>;writeFile(path:string,content:Uint8Array,options?:{exclusive?:boolean}):Promise<void>};
const LIMIT=2*1024*1024;
function safePath(path:string):string {
  if(typeof path!=='string'||path.includes('\0')||path.includes('\\'))throw new Error('Invalid workspace path');
  const parts=path.split('/').filter(Boolean);
  if(parts[0]!=='workspace'||parts.some(part=>part==='.'||part==='..'))throw new Error('Path must stay inside /workspace');
  return '/'+parts.join('/');
}
async function verifyPath(fs:WorkspaceFs,path:string,directory:boolean) {
  const parts=safePath(path).split('/').filter(Boolean);let current='';
  for(let i=0;i<parts.length;i++){
    current+='/'+parts[i];const meta=await fs.lstat(current);
    if(meta.isSymbolicLink || (i<parts.length-1 && !meta.isDirectory))throw new Error('Symbolic links are not supported for transfers');
    if(i===parts.length-1 && (directory?!meta.isDirectory:!meta.isFile))throw new Error(directory?'Choose a directory':'Choose a file');
    if(i===parts.length-1)return meta;
  }
  throw new Error('Invalid workspace path');
}
export async function uploadWorkspaceFile(fs:WorkspaceFs,authorized:boolean,directory:string,name:string,bytes:Uint8Array) {
  if(!authorized)throw new Error('Enable account authentication before transferring workspace files');
  const dir=safePath(directory);
  if(typeof name!=='string'||!name.trim()||name==='.'||name==='..'||/[\\/\u0000-\u001f]/u.test(name)||new TextEncoder().encode(name).length>200)throw new Error('Invalid filename');
  if(!(bytes instanceof Uint8Array)||bytes.length>LIMIT)throw new Error('File exceeds the 2 MiB limit');
  await verifyPath(fs,dir,true);
  const path=dir+'/'+name;await fs.writeFile(path,bytes,{exclusive:true});return {path,size:bytes.length};
}
export async function downloadWorkspaceFile(fs:WorkspaceFs,authorized:boolean,path:string) {
  if(!authorized)throw new Error('Enable account authentication before transferring workspace files');
  const safe=safePath(path),meta=await verifyPath(fs,safe,false);
  if(meta.size>LIMIT)throw new Error('File exceeds the 2 MiB limit');
  const data=new Uint8Array(await new Response(await fs.readFile(safe)).arrayBuffer());
  if(data.length>LIMIT)throw new Error('File exceeds the 2 MiB limit');
  return {name:safe.split('/').at(-1)!,bytes:data};
}
