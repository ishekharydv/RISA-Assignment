'use strict';
// Vercel serverless entry point.
// All imports are deferred so any startup error is caught and returned as JSON.
module.exports = async (req, res) => {
  try {
    const { handleRequest } = require('../app');
    return await handleRequest(req, res);
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({
      error: err.message,
      code: err.code,
      node: process.version,
      stack: (err.stack || '').split('\n').slice(0, 8),
    }));
  }
};
