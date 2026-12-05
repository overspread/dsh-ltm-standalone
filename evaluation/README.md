# 自动记忆语义评测

这里的 20 组多轮对话全部虚构，不读取真实会话或记忆库。它们覆盖自主保存、重复、纠正、条件、否定、撤回、项目范围和隐私。每组使用独立临时库，结束后删除。

## 离线检查

~~~sh
npm ci
npm run eval:semantic -- --validate
npm test
~~~

这只检查语料、评分器和工具合同，**不代表模型语义验收通过**。

## 接入模型

可选示例适配器使用 Chat Completions 格式。显式配置 LTM_EVAL_URL（完整请求 URL）、LTM_EVAL_MODEL 和必要的 LTM_EVAL_API_KEY，然后运行：

~~~sh
npm run eval:semantic -- --adapter evaluation/chat-completions-adapter.mjs --out /tmp/ltm-model-a.json
~~~

换另一个模型再次运行，使用不同报告路径。需要检查稳定性时添加 --repeats 2。每次请求默认最多输出 8192 token，可用 LTM_EVAL_MAX_TOKENS 在 256～32768 范围调整；每轮最多 16 步，不自动重试供应商失败。模型调用可能计费；默认离线检查不会发出模型请求。密钥应通过环境或秘密管理工具注入，不要写进命令历史、适配器、报告或版本库。远程端点必须使用 HTTPS。

也可以自行提供适配器模块，导出 async next({messages, tools, signal})，返回：

~~~js
{
  content: '回复正文',
  toolCalls: [{ id: 'call-1', name: 'memory_session_review', arguments: {} }],
  usage: { inputTokens: 100, outputTokens: 30 }
}
~~~

messages 使用 system/user/assistant/tool；assistant 的调用保存在 toolCalls，tool 结果含 toolCallId。tools 提供真实插件的名称、说明和 JSON Schema。适配器只收到正常上下文和工具，不会收到预期答案；是否调用工具、何时保存和如何更新都由模型决定。所有写入均通过插件实际工具执行。自定义适配器是本地代码，只加载自己信任的模块。

## 如何看结果

报告记录模型标识、开始与结束时间、源码指纹，并分别列出漏记、条件丢失、错误覆盖、禁写内容、额外条目、参数错误与纠正、调用次数、token 数和耗时。网络、限流和超时归入执行失败，单独统计，不当作语义失败。默认报告不包含对话正文；仅排查虚构测试失败时使用 --trace。报告路径必须尚不存在，创建权限为仅当前用户可读写。

评分采用概念和条件匹配，允许不同措辞，但仍会有误判。发布前人工检查失败轨迹，至少运行两个实际模型；不能把脚本化测试适配器的通过结果当作模型能力。该评测不替代 Host/PTC、安装、重启或真实部署验收，也不能证明任意输入都能正确识别敏感内容。
