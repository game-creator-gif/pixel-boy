import { onRequest as handleApi } from './functions/api/[[path]].js';

export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      return handleApi({ request, env, ctx, params: {} });
    }
    return env.ASSETS.fetch(request);
  },
};
