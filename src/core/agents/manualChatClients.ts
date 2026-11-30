import type { ManualGuide } from './manualGuides.js';

type ChatRecipe = Pick<ManualGuide, 'title' | 'steps' | 'docs' | 'command'> & {
  fullEndpoint?: boolean;
  notice?: string;
};

/** Settings in the original client. The gateway supplies the URL, model ID and key separately. */
export const manualChatClients = new Map(Object.entries<ChatRecipe>({
  'copilot-app': {
    title: 'GitHub Copilot App · 自定义模型供应商',
    steps: [
      '登录 GitHub Copilot App，打开 Settings → Model providers → Add provider，选择兼容 OpenAI 的 HTTP 端点。',
      '为供应商命名，在 Base URL 和 API key 中分别填写下方的基础地址和令牌，然后点击 Add provider 保存。',
      '打开新会话的模型选择器，在新增供应商下选中与下方模型 ID 完全一致的模型，发送一条消息验证。',
    ],
    notice: '自带模型供应商功能处于公开预览。使用它需要登录 GitHub 账户，可以不订阅 Copilot。',
    docs: [{ label: 'GitHub Copilot App 官方模型设置', url: 'https://docs.github.com/en/copilot/how-tos/github-copilot-app/add-llm-models' }],
  },
  'vscode-copilot': {
    title: 'VS Code Copilot 聊天 · Custom Endpoint', fullEndpoint: true,
    steps: [
      '在命令面板运行 Chat: Manage Language Models，选择 Add Models → Custom Endpoint，填写分组名和显示名称。',
      '在向导的 API key 提示中粘贴令牌，API 类型选择 Chat Completions。',
      '在随后打开的 chatLanguageModels.json 中编辑该分组的 models 条目：id 填完整模型 ID，url 填下方完整接口 URL。保留向导生成的密钥引用，按所选模型的实际能力填写工具、视觉和 Token 上限。',
      '保存后，在聊天模型选择器中选中刚添加的模型，发送一条消息验证。',
    ],
    notice: '此设置用于 VS Code 聊天。Copilot Business 或 Enterprise 的组织策略可能限制使用个人模型密钥。',
    docs: [{ label: 'VS Code 官方 Custom Endpoint 设置', url: 'https://code.visualstudio.com/docs/agent-customization/model-providers#_add-a-custom-endpoint-model' }],
  },
  'trae-cn': {
    title: 'TRAE 国内版桌面端 · 自定义模型', fullEndpoint: true,
    steps: [
      '在 TRAE 桌面端的 IDE 或 Agent 窗口打开「设置 → 模型 → 添加模型」，选择「自定义模型」。',
      'API 格式选择「OpenAI Chat Completions」，打开「完整 URL」开关，在「自定义请求地址」粘贴下方完整接口 URL。',
      '填入下方完整模型 ID 和 API 密钥，完成连接检测并保存。在新对话中选择该模型，发送一条消息验证。',
    ],
    docs: [{ label: 'TRAE 国内版官方自定义模型文档', url: 'https://docs.trae.cn/ide_custom-models' }],
  },
  'jetbrains-ai': {
    title: 'JetBrains AI Assistant · OpenAI 兼容端点',
    steps: [
      '打开 IDE 的 Settings → Tools → AI Assistant → Providers & API keys，在 Third-party AI providers 区域选择 OpenAI-compatible 端点。',
      '在 URL 中填写下方 API 基础地址，在 API Key 中填写令牌。仅在模型支持工具调用时勾选 Tool calling，然后点击 Test Connection 和 Apply。',
      '打开 AI Chat，在模型选择器的该供应商分组下选择完整模型 ID 对应的模型，发送一条消息验证。',
    ],
    notice: '如需在编辑器内操作等其他 AI Assistant 功能中使用此模型，还需在 Model Assignment 区域为相应功能分配模型。',
    docs: [{ label: 'JetBrains AI Assistant 官方供应商设置', url: 'https://www.jetbrains.com/help/ai-assistant/use-custom-models.html' }],
  },
  'qoder-desktop': {
    title: 'Qoder 独立桌面 Agent · 自定义模型',
    steps: [
      '在 Qoder 独立桌面应用打开 Settings → Models → Add model，在 Provider 的 Custom 分组选择 OpenAI Compatible。',
      '选择 Chat Completions API，填写下方 Base URL、API key 和完整 Model ID。企业版如显示连接类型，使用本机网关时请选择 Direct connection。',
      '按模型实际能力填写上下文和输出上限等设置，点击 Validate and add model。在聊天中选择刚添加的模型并发送一条消息验证。',
    ],
    notice: '本指南适用于 Qoder 独立桌面应用。Qoder IDE 与 Qoder CLI 各有独立的模型设置。',
    docs: [{ label: 'Qoder 桌面应用官方模型设置', url: 'https://docs.qoder.com/qoder/custom-models' }],
  },
  'cherry-studio': {
    title: 'Cherry Studio · 自定义模型服务',
    steps: [
      '打开「设置 → 模型服务 → + 添加服务商」，为服务商命名，在端点设置中选用 OpenAI 聊天端点。',
      '将下方 API 基础地址填入 OpenAI 的 API 地址，填写 API 密钥。核对请求地址预览以 /chat/completions 结尾，保存并启用该服务商。',
      '点击「获取模型列表」并添加完整模型 ID 对应的模型，或点击「+」手动添加该 ID。在新对话中选中此服务商和模型，发送一条消息验证。',
    ],
    docs: [{ label: 'Cherry Studio 官方自定义服务商文档', url: 'https://cherryai.com.cn/docs/zh-cn/pre-basic/providers/zi-ding-yi-fu-wu-shang/' }],
  },
  'cline': {
    title: 'Cline 编辑器扩展 · OpenAI Compatible',
    steps: [
      '打开编辑器的 Cline 面板，点击设置齿轮，在 API Provider 中选择 OpenAI Compatible。',
      '在 Base URL、API Key 和 Model 中分别填写下方基础地址、令牌和完整模型 ID。高级能力和上下文按所选模型实际设置。',
      '保存后用该模型新建 Cline 任务，发送一条消息验证。',
    ],
    docs: [{ label: 'Cline 官方 OpenAI Compatible 配置', url: 'https://docs.cline.bot/provider-config/openai-compatible' }],
  },
  'cline-cli': {
    title: 'Cline CLI · 交互式供应商配置',
    steps: [
      '在终端运行下方命令。首次进入欢迎页时选择 Bring your own provider，然后搜索并选择 OpenAI Compatible。',
      '把 Base URL 中预填的 OpenAI 地址替换为下方基础地址。用 Tab 切换字段，跳过 Azure API Version，在 API Key 输入提示中粘贴令牌，按 Enter 保存。',
      '在 Set model ID 页面把预填模型替换为下方完整模型 ID，保留供应商前缀，按 Enter 确认。',
      '完成设置后运行 cline，确认当前供应商和模型，发送一条消息验证。',
    ],
    command: { label: '交互式配置命令', content: 'cline auth' },
    docs: [{ label: 'Cline CLI 官方命令参考', url: 'https://docs.cline.bot/cli/cli-reference' }, { label: 'OpenAI Compatible 配置字段', url: 'https://docs.cline.bot/provider-config/openai-compatible' }],
  },
}));
