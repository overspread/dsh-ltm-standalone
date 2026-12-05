// Optional development adapter. Runtime memory never uses this client.
// Explicit environment configuration only; no local profile/credential reads.
export const name = 'configured-chat-completions';
export const modelId = process.env.LTM_EVAL_MODEL;
export async function next({ messages, tools, signal }) {
  const endpoint = new URL(process.env.LTM_EVAL_URL ?? '');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:')) throw new Error('Evaluation endpoint must use HTTPS (except loopback).');
  const model = process.env.LTM_EVAL_MODEL;
  if (!model) throw new Error('LTM_EVAL_MODEL is required.');
  const maxTokens = Number(process.env.LTM_EVAL_MAX_TOKENS ?? 8192);
  if (!Number.isInteger(maxTokens) || maxTokens < 256 || maxTokens > 32768) throw new Error('LTM_EVAL_MAX_TOKENS must be 256..32768.');
  const headers = { 'content-type': 'application/json', ...(process.env.LTM_EVAL_API_KEY ? { authorization: 'Bearer ' + process.env.LTM_EVAL_API_KEY } : {}) };
  const body = {
    model,
    max_tokens: maxTokens,
    messages: messages.map(message => {
      if (message.role === 'tool') return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
      return { role: message.role, content: message.content, ...(message.toolCalls?.length ? { tool_calls: message.toolCalls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments) } })) } : {}) };
    }),
    tools: tools.map(tool => ({ type: 'function', function: tool })),
    tool_choice: 'auto',
  };
  const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error' });
  if (!response.ok) { const error = new Error('Configured evaluation provider rejected a request.'); error.status = response.status; throw error; }
  const value = await response.json(); const message = value.choices?.[0]?.message;
  if (!message) throw new Error('Configured evaluation provider returned no message.');
  return { content: message.content ?? '', toolCalls: (message.tool_calls ?? []).map(call => ({ id: call.id, name: call.function?.name, arguments: call.function?.arguments })), usage: { inputTokens: value.usage?.prompt_tokens, outputTokens: value.usage?.completion_tokens } };
}
