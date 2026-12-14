#!/usr/bin/env bash
# Probe: run one DeepSeek builder through msb-wiz end to end and gate its output.
#   doctor -> up builder (no docs relay) -> exec -> Test-AgentOutput -> git apply --check -> down
# Usage: scripts/msb-probe/run.sh [task.md]   (default: the probe task next to this script)
# The builder gets the repository as committed at HEAD. The patch is only checked, never applied.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(git -C "$here" rev-parse --show-toplevel)"
task="${1:-$here/task.md}"
lib="$HOME/.local/share/microsandbox-library"
id=""

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'PROBE FAIL: %s\n' "$*" >&2; exit 1; }

cleanup() {
  if [[ -n "$id" ]]; then
    step "down $id"
    msb-wiz down "$id" --output json | jq -c '{ok, outcome, relay_stopped, warnings}' || true
  fi
}
trap cleanup EXIT

cd "$repo"

step "doctor"
msb-wiz doctor --output json > /tmp/msb-probe-doctor.json || { jq . /tmp/msb-probe-doctor.json; fail "doctor"; }
echo "doctor ok"

step "up builder (base $(git rev-parse --short HEAD))"
up="$(msb-wiz up builder --task "$task" --no-docs --output json)" || { echo "$up" | jq .; fail "up"; }
id="$(jq -r '.run_id' <<<"$up")"
run_dir="$(jq -r '.run_dir' <<<"$up")"
echo "$up" | jq -c '{run_id, run_dir, base_commit, relay, uncommitted_total, warnings}'

step "exec $id"
start=$SECONDS
set +e
ex="$(msb-wiz exec "$id" --output json)"; ex_rc=$?
set -e
echo "exec exit $ex_rc after $((SECONDS - start))s"
# untrusted.* is guest data: shown, never acted on.
echo "$ex" | jq '{ok, success, msb_exit, problem, error, result: .untrusted}'
[[ $ex_rc -eq 0 ]] || fail "exec (exit $ex_rc)"

step "gate: Test-AgentOutput"
gate="$(PROBE_LIB="$lib" PROBE_RUN="$run_dir" NO_COLOR=1 pwsh -NoProfile -NonInteractive -Command '
  $ErrorActionPreference = "Stop"
  Import-Module (Join-Path $env:PROBE_LIB "src/MsbRegistry/MsbRegistry.psd1")
  $o = Join-Path $env:PROBE_RUN "output"
  $g = Test-AgentOutput -Role builder -Path "$o/result.json" -PatchPath "$o/changes.patch" -OutputRoot $o -ExitCode 0
  [pscustomobject]@{ passed = [bool]$g.Passed; reasons = @($g.Reasons) } | ConvertTo-Json -Compress
')"
echo "$gate"
[[ "$(jq -r .passed <<<"$gate")" == "true" ]] || fail "gate"

step "patch: git apply --check (not applied)"
patch="$run_dir/output/changes.patch"
git apply --stat "$patch"
git apply --check "$patch" && echo "patch applies cleanly to the working tree"

step "PROBE PASS ($id)"
