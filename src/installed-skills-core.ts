/** Only explicitly bundled markdown files are addressable; no filesystem traversal. */
export function installedSkills(action:string, id:string, resource:string, files:Record<string,string>) {
  const names=[...new Set(Object.keys(files).filter(p=>/\/SKILL\.md$/u.test(p)).map(p=>p.split('/').at(-2)!))].sort();
  if(action==='list')return {skills:names};
  if(!/^[a-z0-9][a-z0-9-]{0,79}$/u.test(id)||!names.includes(id))throw new Error('Unknown skill');
  const relative=action==='read'?'SKILL.md':resource;
  if(!['read','resource'].includes(action)||!relative||relative.startsWith('/')||relative.split('/').some(x=>x==='..'||x==='.'||!x)||!relative.endsWith('.md'))throw new Error('Invalid skill resource');
  const paths=Object.keys(files).filter(path=>path.endsWith(`/skills/${id}/${relative}`));
  if(paths.length!==1)throw new Error('Skill resource unavailable or ambiguous');
  return {id,resource:relative,content:files[paths[0]]};
}
