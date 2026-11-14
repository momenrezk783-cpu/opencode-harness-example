import type { Plugin } from '@opencode/plugin';
import instructions from '../.agents/skills/modern-web-guidance/SKILL.md?raw';
import { modernGuidance } from './modern-web-guidance-core';
const guides=import.meta.glob('../.agents/skills/modern-web-guidance/guides/**/*.md',{query:'?raw',import:'default',eager:true}) as Record<string,string>;
export function createModernWebGuidancePlugin():Plugin.Plugin {
  return {id:'mizan.modern-web-guidance',async setup(ctx){
    await ctx.agent.transform(editor=>editor.update('build',agent=>{
      agent.system=(agent.system??'')+'\nFor HTML, CSS, accessibility, or browser JavaScript tasks, use the modern_web_guidance tool: read instructions, search, and retrieve relevant guidance. Its corpus is bundled locally; the tool works without a shell or network.';
    }));
    await ctx.tool.transform(editor=>editor.add({name:'modern_web_guidance',description:'Read installed Modern Web Guidance skill instructions, search browser guidance, or retrieve a guide by ID. Runs locally inside the Worker.',input:{type:'object',properties:{action:{type:'string',enum:['instructions','search','retrieve']},query:{type:'string',description:'Focused search phrase or exact guide ID; omit for instructions.'}},required:['action']},options:{codemode:false},async execute(input){const args=typeof input==='object'&&input!==null?input as Record<string,unknown>:{};return {content:JSON.stringify(modernGuidance(String(args.action??''),String(args.query??''),guides,instructions))};}}));
  }};
}
