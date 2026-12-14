import { skillNames } from '../../src/generation/providers.js';
// Reads the XML-tagged data blocks the providers put in the user turn.
export const textParts = (body: any): string[] => body.messages.flatMap((message: any) => typeof message.content === 'string' ? [message.content] : message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text));
export const tagData = (body: any, tag: string) => {
  const text = textParts(body).find(part => part.startsWith(`<${tag}>`));
  return text === undefined ? undefined : JSON.parse(text.slice(tag.length + 3, text.indexOf(`\n</${tag}>`)));
};
// The repair request repeats the first request's user content unchanged, so the cached prefix holds.
export const firstRequestPrefix = (first: any, second: any) => second.messages[0].content.slice(0, first.messages[0].content.length);
// A code-execution call that opens SKILL.md, as Claude does when it reads its attached skill. The command names every skill, so it matches whichever is attached.
export const readsSkill = { type: 'server_tool_use', id: 'srvtoolu_skill', name: 'bash_code_execution', input: { command: skillNames.map(name => `cat /skills/${name}/SKILL.md`).join('; ') } };
