// Minimal MCP stdio server for integration tests (TEMPORARY / TEST DATA). Tools:
//   echo_env  -> which of the probed environment variables the server process can see (names only)
//   send_message -> {success:true,message} like whatsapp-mcp
//   slow -> never answers within the test timeout
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server({ name: 'fake', version: '1.0.0' }, { capabilities: { tools: {} } });
const tool = (name) => ({ name, inputSchema: { type: 'object', properties: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [tool('echo_env'), tool('send_message'), tool('slow')] }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  if (name === 'echo_env') {
    const probe = ['JARVIS_OWNER_CONTROL_TOKEN', 'OPENAI_API_KEY', 'WHATSAPP_BRIDGE_TOKEN', 'WHATSAPP_BRIDGE_PORT'];
    return { content: [{ type: 'text', text: JSON.stringify(probe.filter((key) => process.env[key] !== undefined)) }] };
  }
  if (name === 'send_message') return { content: [{ type: 'text', text: JSON.stringify({ success: true, message: `sent to ${args.recipient}` }) }] };
  if (name === 'slow') { await new Promise((resolve) => setTimeout(resolve, 10_000)); return { content: [] }; }
  return { content: [{ type: 'text', text: 'unknown tool' }], isError: true };
});
await server.connect(new StdioServerTransport());
