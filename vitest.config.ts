import { defineConfig } from 'vitest/config';
import { fileURLToPath, URL } from 'node:url';

// 测试配置：跑在项目根，测试全部是 Node 侧纯 TS 模块（不经过 React 插件）。
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    root: fileURLToPath(new URL('.', import.meta.url)),
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    reporters: 'default',
  },
});
