#!/usr/bin/env bash
# Stands in for both `hc` and `herdr-app`. Records argv to $HC_STUB_LOG and prints canned JSON.
# Shapes mirror hc 0.1.19 and herdr-app 0.1.15 responses observed on 2026-11-13.
printf '%s\n' "$*" >> "${HC_STUB_LOG:?}"
# Who hc would say the text is from: the sending terminal's id, or nobody.
if [[ -n "${HC_STUB_FROM_LOG:-}" ]]; then printf '%s\n' "${HC_TERMINAL_ID:-nobody}" >> "$HC_STUB_FROM_LOG"; fi
case "$1" in
  ls)
    if [[ -n "${HC_STUB_LS:-}" ]]; then echo "$HC_STUB_LS"; exit 0; fi
    echo '{"hidden_finished":0,"terminals":[{"address":"t1","name":"notes","state":"live","status":"idle"},{"address":"t2","name":"build","state":"live","status":{"app":"claude-code","state":"working"}},{"address":"t3","agent":"zsh","state":"live"},{"address":"t4","name":"old","state":"finished"}]}' ;;
  send)
    if [[ -n "${HC_STUB_FAIL_SEND:-}" ]]; then echo '{"error":{"kind":"not_found","message":"no terminal"}}' >&2; exit 3; fi
    echo '{"started":true,"status":"idle","turn":1}' ;;
  run)
    if [[ -n "${HC_STUB_FAIL_RUN:-}" ]]; then echo '{"error":{"kind":"spawn_failed","message":"cannot start"}}' >&2; exit 1; fi
    echo '{"address":"t9","agent":"claude","state":"live","turn":0}' ;;
  *)
    echo '{"ok":true}' ;;
esac
