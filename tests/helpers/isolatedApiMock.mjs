export const buildIsolatedApiMockScript = (initialState, handleRequest) => `
  (() => {
    const storageKey = '__isolatedApiMockState';
    let state;
    try { state = JSON.parse(sessionStorage.getItem(storageKey) || 'null'); } catch { state = null; }
    if (!state) state = ${JSON.stringify({ ...initialState, apiCalls: [] })};
    const persist = () => sessionStorage.setItem(storageKey, JSON.stringify(state));
    window.__testPostgres = state;
    persist();
    const nativeFetch = window.fetch.bind(window);
    const handleRequest = (${handleRequest.toString()});
    window.fetch = async (input, init = {}) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init);

      const method = String(init.method || 'GET').toUpperCase();
      let requestBody = null;
      if (init.body) {
        try { requestBody = JSON.parse(init.body); } catch { requestBody = init.body; }
      }
      state.apiCalls.push({ method, path: url.pathname });
      persist();
      const result = await handleRequest({ state, path: url.pathname, method, body: requestBody });
      const response = result || { status: 404, body: { error: 'Unhandled isolated API request.' } };
      persist();
      return new Response(JSON.stringify(response.body || {}), {
        status: response.status || 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };
  })();
`;
