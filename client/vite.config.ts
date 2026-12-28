import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const isolated = process.env.MAIL_LOCAL_VERIFY === '1' || mode === 'test';
  const env: Record<string,string> = isolated ? {} : loadEnv(mode, process.cwd(), 'VITE_');
  const proxyTarget = env.VITE_API_PROXY_TARGET || 'http://localhost:3001';

  return {
    envDir: isolated ? false : undefined,
    plugins: [react()],
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) {
              return 'react-vendor';
            }
            if (/node_modules\/recharts\//.test(id)) {
              return 'recharts-vendor';
            }
            if (/node_modules\/(?:@tiptap\/|prosemirror-)/.test(id)) {
              return 'tiptap-vendor';
            }
            return undefined;
          },
        },
      },
    },
    server: {
      host: process.env.MAIL_DEV_LAN === '1' ? '0.0.0.0' : '127.0.0.1',
      port: 5173,
      proxy: {
        '/api': {
          target: proxyTarget,
          changeOrigin: true,
          ws: true,
        },
        '/uploads': {
          target: proxyTarget,
          changeOrigin: true,
        }
      }
    }
  };
});
