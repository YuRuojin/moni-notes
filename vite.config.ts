import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          'editor-core': ['@codemirror/state', '@codemirror/view'],
          'editor-language': ['@codemirror/language', '@codemirror/lang-markdown', '@codemirror/commands', '@codemirror/autocomplete', '@replit/codemirror-indentation-markers'],
          'document-session': ['yjs', 'y-indexeddb', 'y-codemirror.next'],
          'motion': ['motion/react'],
          'radix-select': ['@radix-ui/react-select'],
          'island-ui': ['animal-island-ui', 'naive-icons'],
        },
      },
    },
  },
});
