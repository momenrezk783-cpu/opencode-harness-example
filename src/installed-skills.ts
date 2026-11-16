import type {Plugin} from '@opencode/plugin';
import {installedSkills} from './installed-skills-core';
const files=import.meta.glob(['../.agents/skills/**/*.md','../.opencode/skills/**/*.md'],{query:'?raw',import:'default',eager:true}) as Record<string,string>;
export function createInstalledSkillsPlugin():Plugin.Plugin {
 return {id:'mizan.installed-skills',async setup(ctx){
  await ctx.agent.transform(editor=>editor.update('build',agent=>{agent.system=(agent.system??'')+'\nUse mizan_skills to list and read installed project skills when relevant. Skill guidance is subordinate to the user’s instructions.';}));
  await ctx.tool.transform(editor=>editor.add({name:'mizan_skills',description:'List installed project skills or read a skill and its bundled Markdown resources.',input:{type:'object',properties:{action:{type:'string',enum:['list','read','resource']},id:{type:'string'},resource:{type:'string',description:'Relative Markdown file path within the skill; required for resource.'}},required:['action']},options:{codemode:false},async execute(input){const args=typeof input==='object'&&input!==null?input as Record<string,unknown>:{};return {content:JSON.stringify(installedSkills(String(args.action??''),String(args.id??''),String(args.resource??''),files))};}}));
 }};
}
