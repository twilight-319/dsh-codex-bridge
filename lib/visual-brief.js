const fields = {
  artDirection: '美术方向',
  composition: '构图',
  subjectDesign: '主体造型',
  motion: '动作与节奏',
  finish: '细节处理',
}

export const visualBriefSchema = {
  type: 'object',
  additionalProperties: false,
  anyOf: Object.keys(fields).map(key => ({ required: [key], properties: { [key]: { pattern: '\\S' } } })),
  properties: {
    artDirection: {type:'string',maxLength:800,description:'具体决定画风、色彩或光线，以及画面的主次关系。'},
    composition: {type:'string',maxLength:800,description:'具体决定主体比例、视角、放置位置、前后层次或留白。'},
    subjectDesign: {type:'string',maxLength:800,description:'决定能画出来的轮廓、关键结构及其接触或遮挡关系。'},
    motion: {type:'string',maxLength:800,description:'有动画时填写关键动作、接触点、速度联动和循环。'},
    finish: {type:'string',maxLength:800,description:'可选，决定边缘、材质、细节密度或画幅适配。'},
  },
}

export function visualExecutionInput(input) {
  const {visualBrief, ...task} = input
  if (visualBrief === undefined) return task
  if (visualBrief === null || typeof visualBrief !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(visualBrief)) ||
      Object.keys(visualBrief).some(key => !Object.hasOwn(fields, key))) {
    throw new Error('visualBrief 必须是只包含制作说明字段的普通对象。')
  }
  const lines = []
  for (const [key, label] of Object.entries(fields)) {
    if (!Object.hasOwn(visualBrief, key)) continue
    const value = visualBrief[key]
    if (typeof value !== 'string' || [...value].length > 800) throw new Error(`visualBrief.${key} 必须是最多 800 字符的字符串。`)
    if (value.trim()) lines.push(`- ${label}：${value.trim()}`)
  }
  if (lines.length === 0) throw new Error('visualBrief 至少需要一个非空字段。')
  task.plan = [task.plan?.trim(), '按以下 Codex 制作说明执行。结合用户原始要求保留未指定的创作空间。', ...lines].filter(Boolean).join('\n')
  if (task.executionMode === 'direct') task.executionMode = task.review === true ? 'reviewed' : 'planned'
  return task
}
