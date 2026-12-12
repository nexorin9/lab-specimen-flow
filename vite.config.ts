import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

// 渲染进程（React）构建配置。主进程（Electron / 运行引擎）走 Node 原生 TS，
// 不进 Vite 打包，两者共用 src/core 与 src/engine 的纯 TS 模块。
// 测试配置在 vitest.config.ts（测试不经过 React 插件，单列一份避免依赖耦合）。
export default defineConfig({
  root: 'src/ui',
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    outDir: fileURLToPath(new URL('./dist', import.meta.url)),
    emptyOutDir: true,
    target: 'chrome128',
  },
  server: {
    // 固定绑本机回环：开发服务不对院内网段暴露；也免得 localhost 解析到
    // IPv6 的 ::1 时，Electron 侧按 127.0.0.1 连不上
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
});
