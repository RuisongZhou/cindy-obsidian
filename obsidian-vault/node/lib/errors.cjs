// Errors that carry a machine-readable code back to the host.

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

module.exports = { makeError };
