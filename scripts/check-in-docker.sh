#!/bin/sh
# The official harness uses POSIX process groups for kill/restart tests.
set -eu
mkdir -p /tmp/switchboard
cd /workspace
tar --exclude=node_modules --exclude=.git --exclude=.check-logs --exclude=.env --exclude=dist -cf - . |
  tar -xf - -C /tmp/switchboard
cd /tmp/switchboard
npm run scaffold:install
# Preserve the mock provider's localhost issuer on the checker side.
node -e "
const net = require('node:net');
net.createServer(client => {
  const upstream = net.connect(4020, 'idp');
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.pipe(upstream).pipe(client);
}).listen(4020);
" &
export MONGO_URL=mongodb://mongo:27017/switchboard
export REDIS_URL=redis://redis:6379
export PIGEON_URL=http://pigeon:4010
export SB_LOG_DIR=/workspace/.check-logs
if [ "${1:-}" = --full ]; then
  shift
  npm run check:full -- "$@"
  cp CHECK_REPORT.json /workspace/
else
  npm run check -- "$@"
fi
