#!/bin/bash
# At login: start LM Studio's server and load the live model (decision 46). One model serves the
# live copy and development; if it is already loaded, it is left as it is.
# Right after a restart LM Studio may not be ready yet (its start was once killed and the model
# never loaded), so each step is tried again, 15 s apart, for about 2.5 minutes (decision 107).
set -euo pipefail
source "$(dirname "$0")/common.sh"

MODEL="$(env_value LLM_MODEL)"
CONTEXT="$(env_value LLM_CONTEXT_TOKENS)"
MODEL="${MODEL:-qwen/qwen3-vl-4b}"
CONTEXT="${CONTEXT:-16384}"
TRIES="${LLM_START_TRIES:-10}"
WAIT=15

log() { echo "$(date '+%F %T') $*"; }

# A command stopped after $1 seconds (macOS has no `timeout`), so a hung LM Studio is tried again.
# It runs in its own process group, and the whole group is stopped: nothing it started is left
# holding the output open.
limited() {
    perl -e '
        my $seconds = shift;
        my $pid = fork() // die "fork: $!";
        if ($pid == 0) { setpgrp(0, 0); exec @ARGV or die "exec: $!" }
        $SIG{ALRM} = sub { kill "KILL", -$pid; waitpid($pid, 0); exit 124 };
        alarm $seconds;
        waitpid($pid, 0);
        exit($? & 127 ? 128 + ($? & 127) : $? >> 8);
    ' "$@"
}

loaded() { limited 30 "$LMS" ps 2>/dev/null | grep -qF "$MODEL"; }

for try in $(seq 1 "$TRIES"); do
    if loaded; then
        log "$MODEL already loaded"
        exit 0
    fi
    if ! limited 60 "$LMS" server start; then
        log "try $try of $TRIES: LM Studio server not ready, waiting ${WAIT}s"
    elif ! limited 300 "$LMS" load "$MODEL" --context-length "$CONTEXT" --yes; then
        log "try $try of $TRIES: $MODEL did not load, waiting ${WAIT}s"
    elif loaded; then
        log "$MODEL loaded"
        exit 0
    else
        log "try $try of $TRIES: $MODEL not listed after loading, waiting ${WAIT}s"
    fi
    [[ $try -lt $TRIES ]] && sleep "$WAIT"
done
fail "$MODEL not loaded after $TRIES tries: see this log; then make llm-load"
