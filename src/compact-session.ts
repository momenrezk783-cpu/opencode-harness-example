/** Compact the model context while retaining the durable history. */
type Message={type:string;id:string;status?:string;summary?:string};
type SessionHandle={history():Promise<readonly Message[]>};
type SessionsApi={compact(input:{sessionID:string;delivery:'queue'}):Promise<{id:string}>;wait(input:{sessionID:string}):Promise<void>};
export async function compactSession(api:SessionsApi,handle:SessionHandle,sessionID:string){
  const receipt=await api.compact({sessionID,delivery:'queue'});
  await api.wait({sessionID});
  const history=await handle.history();
  const summary=history.find(message=>message.id===receipt.id&&message.type==='compaction'&&message.status==='completed');
  if(!summary||typeof summary.summary!=='string'||!summary.summary.trim())throw new Error('Compaction did not save a summary');
  return {id:summary.id};
}
