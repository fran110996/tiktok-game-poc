// =============================================================
// copilot/routes/util.js
// =============================================================

// Wrap async handlers so errors become JSON responses.
function handle(fn) {
  return async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (err) {
      let status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
      // OpenAI said 401/403 (bad or revoked API key): that is not OUR login.
      // Sending 401 would make the browser think the user was logged out.
      if (err.openai && (status === 401 || status === 403)) status = 502;
      if (status >= 500) console.error('[Copilot]', req.method, req.originalUrl, '→', err.message);
      if (!res.headersSent) res.status(status).json({ error: err.message || 'Server error' });
    }
  };
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

module.exports = { handle, httpError };
