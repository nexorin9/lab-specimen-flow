/**
 * 渲染进程入口。
 *
 * 只负责挂载 React 与引入三层样式（基底 / 外壳 / 组件），不含业务逻辑。
 * 主进程（Electron / 运行引擎 / MLLP 监听 / 托盘）由 src/main 承载。
 *
 * `?preview=1` 打开**骨架预览页**：同一套组件与令牌，喂确定性样例数据，
 * 用来评审七态与版式。默认打开的是产品界面（接真实运行数据）。
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import PreviewApp from './PreviewApp.tsx';
import './base.css';
import './app.css';
import './components/components.css';
import './config.css';

const host = document.getElementById('root');

if (!host) {
  throw new Error('渲染进程挂载点 #root 不存在');
}

const isPreview = new URLSearchParams(window.location.search).get('preview') === '1';

createRoot(host).render(
  <StrictMode>{isPreview ? <PreviewApp /> : <App />}</StrictMode>,
);
