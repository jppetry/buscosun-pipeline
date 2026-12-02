#!/usr/bin/env bash
# retry.sh <command> [args...] — runs a command up to 3 times (30 s, 60 s pause). For setup steps such as npm install
# (02.12.: a package version the registry had just listed answered 404). Never for producers: they ask the sources.
for n in 1 2 3; do
  "$@" && exit 0
  rc=$?
  [ "$n" = 3 ] && break
  echo "retry.sh: attempt $n failed (exit $rc), next in $(( n * ${RETRY_PAUSE_SEC:-30} )) s" >&2
  sleep $(( n * ${RETRY_PAUSE_SEC:-30} ))
done
exit "$rc"
