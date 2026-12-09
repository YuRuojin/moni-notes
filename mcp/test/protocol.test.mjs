import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

test('official MCP client discovers tools and reads the plugin authoring guide', async () => {
  const client = new Client({ name: 'moni-notes-protocol-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
    stderr: 'pipe',
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    for (const expected of [
      'get_vault',
      'search_documents',
      'read_document',
      'list_backlinks',
      'create_document',
      'apply_document_patch',
      'get_revision',
      'list_changes',
      'get_plugin_manifest_schema',
      'get_plugin_authoring_guide',
      'install_plugin',
      'set_plugin_enabled',
      'remove_plugin',
    ]) assert.ok(names.includes(expected), `缺少工具 ${expected}`);

    const result = await client.callTool({ name: 'get_plugin_authoring_guide', arguments: {} });
    assert.equal(result.isError, undefined);
    const guide = JSON.parse(result.content[0].text);
    assert.equal(guide.manifest.apiVersion, 1);
    assert.equal(guide.example['manifest.json'].id, 'agent-example');
    assert.ok(guide.worker.calls.some((call) => call.method === 'document.apply'));
  } finally {
    await client.close();
  }
});
