#!/bin/sh
set -eu
node --import tsx scripts/wait-for-services.ts --migrate
exec "$@"
