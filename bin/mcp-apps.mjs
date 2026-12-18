import fs from 'node:fs';

const taskCardResource = {
  uri: 'ui://dsh-bridge/task.html',
  name: 'DSH 任务进度与结果',
  mimeType: 'text/html;profile=mcp-app',
};
const taskCardMeta = { ui: { resourceUri: taskCardResource.uri } };
const taskCardToolMeta = { ui: { ...taskCardMeta.ui, preferredModelDisplayMode: 'inline' } };

export const panelTool = {
  name: 'dsh_task_panel',
  description: '用户要在原对话查看已有任务时，挂载任务进度和结果卡。只读取原编号，禁止重新提交。',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: { type:'object', properties:{ taskId:{ type:'string' } }, required:['taskId'], additionalProperties:false },
  _meta: taskCardToolMeta,
};

export function createTaskCard() {
  let enabled = false;
  return {
    get enabled() { return enabled; },
    negotiate(capabilities) {
      const mimeTypes = capabilities?.extensions?.['io.modelcontextprotocol/ui']?.mimeTypes;
      enabled = Array.isArray(mimeTypes) && mimeTypes.includes(taskCardResource.mimeType);
    },
    listResources() {
      return enabled ? [taskCardResource] : [];
    },
    readResource(uri) {
      if (!enabled || uri !== taskCardResource.uri) return null;
      const { mimeType } = taskCardResource;
      const text = fs.readFileSync(new URL('../lib/task-card.html', import.meta.url), 'utf8');
      return { contents: [{ uri, mimeType, text }] };
    },
    decorateTools(tools, supportsCard) {
      if (!enabled) return tools;
      return [...tools.map(tool => supportsCard(tool) ? { ...tool, _meta: taskCardToolMeta } : tool), panelTool];
    },
    result(content, textContent = content) {
      return {
        content: [{ type: 'text', text: JSON.stringify(textContent) ?? '' }],
        structuredContent: content,
        _meta: taskCardMeta,
      };
    },
  };
}
