/** OpenCode question forms belong to one session and resume its current run. */
export type QuestionField = { key: string; title?: string; description?: string; type: 'string' | 'multiselect'; options?: Array<{value:string;label?:string;description?:string}>; custom?: boolean };
export type QuestionForm = { id: string; sessionID: string; title: string; fields: QuestionField[] };
type Answer = Record<string, string | string[]>;
type FormsApi = {
  list(input:{sessionID:string}): Promise<Array<{id:string;sessionID:string;metadata?:Record<string, unknown>}>>;
  get(input:{sessionID:string;formID:string}): Promise<{id:string;sessionID:string;title:string;metadata?:Record<string,unknown>;fields:readonly unknown[];state:{status:string}}>;
  reply(input:{sessionID:string;formID:string;answer:Answer}): Promise<void>;
};
export async function listQuestionForms(api:FormsApi,sessionID:string):Promise<QuestionForm[]> {
  const listed=await api.list({sessionID});
  const candidates=listed.filter(form=>form.sessionID===sessionID && form.metadata?.kind==='question').slice(0,10);
  const details=await Promise.all(candidates.map(form=>api.get({sessionID,formID:form.id})));
  return details.filter(form=>form.sessionID===sessionID && form.metadata?.kind==='question' && form.state.status==='pending')
    .map(form=>({id:form.id,sessionID:form.sessionID,title:form.title,fields:form.fields as QuestionField[]}));
}
export async function replyQuestionForm(api:FormsApi,sessionID:string,formID:string,answer:Answer):Promise<void> {
  if(typeof formID!=='string'||formID.length>160||!answer||typeof answer!=='object'||Array.isArray(answer))throw new Error('Invalid question response');
  const form=await api.get({sessionID,formID});
  if(form.sessionID!==sessionID || form.id!==formID || form.metadata?.kind!=='question' || form.state.status!=='pending')throw new Error('Question is unavailable');
  const fields=form.fields as QuestionField[];
  if(fields.length<1||fields.length>12||Object.keys(answer).length!==fields.length)throw new Error('Answer every question');
  for(const field of fields){
    const value=answer[field.key];
    const values=Array.isArray(value)?value:[value];
    if(!['string','multiselect'].includes(field.type)|| (field.type==='string' && typeof value!=='string') || (field.type==='multiselect' && !Array.isArray(value)) || values.length<1 || values.length>20 || values.some(item=>typeof item!=='string'||!item.trim()||item.length>1000))throw new Error('Invalid answer');
    if(!field.custom && values.some(item=>!field.options?.some(option=>option.value===item)))throw new Error('Choose an available option');
  }
  await api.reply({sessionID,formID,answer});
}
