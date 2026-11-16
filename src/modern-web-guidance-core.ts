/** Local guidance corpus; no network or credentials are needed at runtime. */
export function modernGuidance(action:string, query:string, guides:Record<string,string>, instructions:string) {
  if(action==='instructions')return {instructions};
  if(typeof query!=='string'||query.length>200)throw new Error('Invalid guide query');
  const entries=Object.entries(guides).map(([path,content])=>({id:path.split('/').at(-1)!.replace(/\.md$/,''),content}));
  if(action==='retrieve') {
    const found=entries.find(item=>item.id===query.trim());
    if(!found)throw new Error('Guide not found');
    return {id:found.id,guide:found.content};
  }
  if(action!=='search')throw new Error('Use instructions, search, or retrieve');
  const words=query.toLowerCase().match(/[a-z0-9-]{3,}/g)??[];
  if(!words.length)throw new Error('Enter a focused search query');
  const results=entries.map(item=>({id:item.id,description:item.content.split('\n').find(line=>line.trim()&&!line.startsWith('#'))?.slice(0,400)??'',score:words.reduce((n,word)=>n+(item.id.includes(word)?4:0)+(item.content.slice(0,1200).toLowerCase().includes(word)?1:0),0)}))
    .filter(item=>item.score>0).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).slice(0,10);
  return {results};
}
