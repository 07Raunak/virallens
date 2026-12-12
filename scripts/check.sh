#!/usr/bin/env bash
set -euo pipefail

npm run lint
npm run typecheck
npm run format:check
npm run test
