import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 开发时 UI 单独跑在 5173，通过代理把 /v1 /api 转给本地网关（默认 17888）；
// 生产用 `npm run build` 产出 dist/，由网关 server 直接静态托管，无需代理。
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:17888',
      '/v1': 'http://127.0.0.1:17888',
    },
  },
  build: {
    outDir: 'dist',
  },
});
