#!/bin/sh
# A stand-in for `claude -p` when lightcode asks for a summary: records its arguments (one per
# line) in $SUMMARY_ARGS when set, and answers with two plain sentences.
if [ -n "${SUMMARY_ARGS:-}" ]; then for a in "$@"; do printf '%s\n' "$a"; done > "$SUMMARY_ARGS"; fi
printf 'The user asked for a fix. The assistant changed the parser and found the bug.\n'
