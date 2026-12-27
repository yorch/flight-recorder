#!/bin/sh
# Prints the settings a Linux host needs for the runner and the console, as shell assignments:
#   eval "$(sh scripts/host-env.sh)"
# Values already set in the environment are kept. On macOS and Windows it prints nothing.
set -eu
[ "$(uname -s)" = Linux ] || exit 0

# Containers cannot reach the host's loopback, so the runner listens on the docker bridge. Docker
# Desktop forwards to the loopback itself, and its bridge is inside a VM.
if [ -z "${RUNNER_BIND:-}" ] && [ "$(docker info -f '{{.OperatingSystem}}' 2>/dev/null)" != 'Docker Desktop' ]; then
  gateway="$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)"
  if [ -n "$gateway" ]; then
    echo "export RUNNER_BIND='$gateway:7071'"
  else
    echo 'host-env.sh: no docker bridge found; set RUNNER_BIND to an address that containers can reach (is Docker running?)' >&2
  fi
fi

# The console shares ./data and ./secrets with the runner, so it runs as the same user.
if [ -z "${UI_UID:-}" ]; then echo "export UI_UID='$(id -u)'"; fi
if [ -z "${UI_GID:-}" ]; then echo "export UI_GID='$(id -g)'"; fi
