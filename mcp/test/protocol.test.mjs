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
      'get_theme_schema',
      'validate_theme',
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

    const schema = JSON.parse((await client.callTool({ name: 'get_theme_schema', arguments: {} })).content[0].text);
    assert.deepEqual(schema.properties.apiVersion.enum, [1, 2]);
    assert.ok(Object.keys(schema.properties.slots.properties).includes('button:primary:hover'));

    const tokens = {
      light: { '--animal-bg-color': '#ffffff', '--moni-tooltip-bg': '#0b0b0f', '--moni-tooltip-text': '#ffffff' },
      dark: { '--animal-bg-color': '#000000', '--moni-tooltip-bg': '#f5f5f7', '--moni-tooltip-text': '#0b0b0f' },
    };
    const accepted = JSON.parse((await client.callTool({
      name: 'validate_theme',
      arguments: { manifest: { apiVersion: 2, id: 'agent-theme', label: 'Agent 主题', tokens, slots: { button: { borderRadius: '12px' } } } },
    })).content[0].text);
    assert.equal(accepted.valid, true);
    assert.equal(accepted.theme.slots.button.borderRadius, '12px');

    const rejected = JSON.parse((await client.callTool({
      name: 'validate_theme',
      arguments: { manifest: { apiVersion: 2, id: 'agent-theme', label: 'Agent 主题', tokens, slots: { button: { height: '44px' } } } },
    })).content[0].text);
    assert.equal(rejected.valid, false);
    assert.ok(rejected.issues.some((issue) => issue.includes('盒尺寸')));
  } finally {
    await client.close();
  }
});
