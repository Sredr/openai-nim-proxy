function log(level, event, fields = {}) {
  const record = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...fields,
  };
  console[level](JSON.stringify(record));
}

function safeErrorMessage(value) {
  return String(value ?? 'Unknown error')
    .replace(/Bearer\s+[^\s,;"']+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, '$1[REDACTED]')
    .slice(0, 500);
}

module.exports = { log, safeErrorMessage };
