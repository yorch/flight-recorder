#!/bin/sh
# Writes the fixture test secrets into ./secrets/ (gitignored). Existing files are
# kept unless --force is given; ANTHROPIC_API_KEY / OPENAI_API_KEY are never touched.
set -eu
FORCE=${1:-}
case "$FORCE" in '' | --force) ;; *) echo "usage: setup-test-secrets.sh [--force]" >&2; exit 2 ;; esac

put() { # $1 = name, $2 = value
  if [ -s "secrets/$1" ] && [ -z "$FORCE" ]; then
    echo "kept existing secrets/$1 (--force replaces it with the fixture value)"
  else
    printf '%s' "$2" > "secrets/$1"
    echo "wrote secrets/$1"
  fi
}

mkdir -p secrets
put TEST_USER_EMAIL 'agent@example.test'
put TEST_USER_PASSWORD 's3cret-test-pw'
