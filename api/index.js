'use strict';
let handleRequest;
let loadError = null;
try {
  ({ handleRequest } = require('../server'));
} catch (err) {
  loadError = err;
}

module.exports = (req, res) => {
  if (loadError) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({
      error: loadError.message,
      code: loadError.code,
      node: process.version,
      stack: loadError.stack,
    }));
    return;
  }
  return handleRequest(req, res);
};
