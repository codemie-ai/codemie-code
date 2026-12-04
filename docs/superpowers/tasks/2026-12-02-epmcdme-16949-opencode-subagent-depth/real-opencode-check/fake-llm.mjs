// Scripted fake OpenAI-compatible model. No real LLM. Every model turn either calls the `subagent`
// tool (until a counter says stop) or answers "done". Logs each request so we can see how deep nesting went.
import http from 'node:http';
import { appendFileSync, writeFileSync } from 'node:fs';

const LOG = process.env.FAKE_LOG || '/tmp/oc-depth/fake.log';
const PORT = Number(process.env.FAKE_PORT || 18080);
writeFileSync(LOG, '');
const log = (o) => appendFileSync(LOG, JSON.stringify(o) + '\n');

function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}
const base = (delta, finish = null) => ({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] });

http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(body); } catch { /* not json */ }
    const msgs = j.messages || [];
    const tools = (j.tools || []).map((t) => t.function?.name);
    const toolResults = msgs.filter((m) => m.role === 'tool');
    const lastTool = toolResults[toolResults.length - 1];
    const sys = msgs.filter((m) => m.role === 'system').map((m) => String(m.content).slice(0, 60)).join('|');
    // depth marker: each nested subagent prompt carries "LEVEL n"
    const userText = msgs.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join(' ');
    const m = userText.match(/LEVEL (\d+)/g);
    const level = m ? Math.max(...m.map((x) => Number(x.split(' ')[1]))) : 0;
    log({ url: req.url, level, hasSubagentTool: tools.includes('subagent'), nTools: tools.length, nToolResults: toolResults.length, lastTool: lastTool ? String(lastTool.content).slice(0, 160) : null });

    if (!req.url.includes('chat/completions')) { res.writeHead(404); res.end('{}'); return; }

    // After a tool result, finish; otherwise try to spawn the next level.
    if (lastTool || !tools.includes('subagent')) {
      return sse(res, [base({ role: 'assistant', content: `done at level ${level}` }), base({}, 'stop')]);
    }
    const args = JSON.stringify({ prompt: `LEVEL ${level + 1}: spawn the next level`, description: `level ${level + 1}`, agent: 'nest' });
    sse(res, [
      base({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${level + 1}`, type: 'function', function: { name: 'subagent', arguments: '' } }] }),
      base({ tool_calls: [{ index: 0, function: { arguments: args } }] }),
      base({}, 'tool_calls'),
    ]);
  });
}).listen(PORT, '127.0.0.1', () => console.log(`fake llm on ${PORT}`));
