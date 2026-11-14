export type PermissionRequest={id:string;sessionID:string;action:string;resources:string[];message?:string};
type PermissionsApi={list(input:{sessionID:string}):Promise<PermissionRequest[]>;get(input:{sessionID:string;requestID:string}):Promise<PermissionRequest>;reply(input:{sessionID:string;requestID:string;decision:'once'|'reject'}):Promise<void>};
export async function listPermissions(api:PermissionsApi,sessionID:string){return (await api.list({sessionID})).filter(item=>item.sessionID===sessionID).slice(0,10)}
export async function replyPermission(api:PermissionsApi,sessionID:string,requestID:string,decision:'once'|'reject'){
 if(typeof requestID!=='string'||requestID.length>160||!['once','reject'].includes(decision))throw new Error('Invalid permission response');
 const request=await api.get({sessionID,requestID});if(request.sessionID!==sessionID||request.id!==requestID)throw new Error('Permission request is unavailable');
 await api.reply({sessionID,requestID,decision});
}
