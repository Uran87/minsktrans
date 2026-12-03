import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  // В dev-режиме запросы к /api проксируются на реальный API,
  // поэтому браузер не упирается в CORS.
  const apiTarget =
    env.VITE_DEV_API_TARGET || process.env.VITE_DEV_API_TARGET || 'http://127.0.0.1:3000';

  // Базовый путь приложения берём из публичного адреса (HOME_PAGE).
  // Например, https://nipd.by/mtrans/ → base "/mtrans/".
  const homePage = String(process.env.HOME_PAGE || env.HOME_PAGE || '').trim();
  let base = '/';

  if (homePage) {
    try {
      const path = new URL(homePage).pathname || '/';
      base = path.endsWith('/') ? path : `${path}/`;
    } catch {
      const path = homePage.startsWith('/') ? homePage : `/${homePage}`;
      base = path.endsWith('/') ? path : `${path}/`;
    }
  }

  // В dev/preview клиент ходит на <base>api/..., поэтому проксируем и корневой /api,
  // и путь с базовым префиксом (например, /mtrans/api → /api).
  const proxy = {
    '/api': {
      target: apiTarget,
      changeOrigin: true,
      secure: false,
    },
  };

  if (base !== '/') {
    const prefix = base.replace(/\/$/, '');
    const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    proxy[`${prefix}/api`] = {
      target: apiTarget,
      changeOrigin: true,
      secure: false,
      rewrite: (path) => path.replace(new RegExp(`^${escapedPrefix}/api`), '/api'),
    };
  }

  return {
    base,
    server: {
      host: '0.0.0.0',
      port: 5173,
      strictPort: true,
      proxy,
    },
    preview: {
      host: '0.0.0.0',
      port: 4173,
      proxy,
    },
    build: {
      target: 'es2020',
      sourcemap: false,
    },
  };
});
