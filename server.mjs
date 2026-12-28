import readline from 'node:readline';
import { CodexAppServerClient } from './lib/app-server-client.mjs';
import { buildTools } from './lib/tools.mjs';
import { buildProviderInstructions } from './lib/guards.mjs';
import { Orchestrator } from './lib/orchestrator.mjs';

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'codex-orchestrator', version: '1.0.0' };

const client = new CodexAppServerClient();
let toolMap = new Map();
const callTool = (name, args) => {
  const t = toolMap.get(name);
  if (!t) throw new Error(`Unknown tool: ${name}`);
  return t.handler(args || {});
};
const orchestrator = new Orchestrator({ client, callTool });
const tools = buildTools(client, orchestrator);
toolMap = new Map(tools.map((t) => [t.name, t]));
if (process.env.CODEX_MCP_ORCH_AUTOSTART === '1') orchestrator.state.running = true;
orchestrator.attach();

function writeMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sendResult(id, result) {
  writeMsg({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  writeMsg({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
}

function formatToolResult(payload, isError = false) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

async function handleRequest(msg) {
  const { id, method, params } = msg;

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOLS[1];
      const instructions = buildProviderInstructions();
      sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
        ...(instructions ? { instructions } : {}),
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, {
        tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const tool = toolMap.get(toolName);
      if (!tool) {
        sendError(id, -32602, `Unknown tool: ${toolName}`);
        return;
      }
      try {
        const result = await tool.handler(params?.arguments || {});
        sendResult(id, formatToolResult(result, false));
      } catch (err) {
        sendResult(id, formatToolResult({ error: err?.message || String(err) }, true));
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err?.message || String(err));
  }
}

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { orchestrator.stop(); } catch {}
  client.close();
}

process.on('exit', shutdown);
process.on('SIGINT', () => { shutdown(); process.exit(0); });
process.on('SIGTERM', () => { shutdown(); process.exit(0); });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line || !line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
    return;
  }
  handleRequest(msg);
});

rl.on('close', () => {
  shutdown();
  process.exit(0);
});
