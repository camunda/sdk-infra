#!/usr/bin/env bash
# Compare command for .github/workflows/sdk-api-compat-selftest.yml.
#
# Called by sdk-api-compat.yml (through scripts/api-compat.sh) as
#   <this> <base-sha> <new-sha> <case> <expect-approved> <old-dir> <new-dir>
# It checks what only a real pull_request run can show, then runs a real SDK
# comparator:
#   1. PR-mode base checkout: <old-dir> is a separate checkout of the PR base
#      commit, outside <new-dir>, and <new-dir> is the commit under test (the PR merge commit).
#   2. Label re-evaluation: the policy saw API_COMPAT_APPROVED == <expect-approved>,
#      the api-break-approved label as it stands on this (labeled/unlabeled) event.
#   3. The JS SDK's scripts/api-compat.ts (checked out at $API_COMPAT_JS_SDK_DIR)
#      judges tests/fixtures/api-compat/js/<case> against .../baseline.
#
# <case> compatible: the comparator must report no breaks (exit 0).
# <case> breaking:   the comparator must report breaks (exit 1). With the label the
#   break is passed on (exit 1) so the policy's approval path is exercised. Without
#   it this exits 0 after asserting the break: an unapproved break fails the job,
#   which would make every PR to this repo red; that path is covered against the same
#   policy script by tests/api-compat.test.mjs.
#
# Exit: 0 / 1 as above, 2 when an assertion fails (the policy then fails the job).
set -uo pipefail

fail() { echo "selftest: $*" >&2; exit 2; }

[ "$#" -eq 6 ] || fail "usage: $0 <base-sha> <new-sha> <case> <expect-approved> <old-dir> <new-dir>"
base_sha="$1" new_sha="$2" case_name="$3" expect_approved="$4" old_dir="$5" new_dir="$6"
sdk_dir="${API_COMPAT_JS_SDK_DIR:-${RUNNER_TEMP:-}/js-sdk}"

# 1. PR-mode base checkout.
[ -n "$base_sha" ] && [ -n "$new_sha" ] || fail "base or head SHA is empty: not a pull_request run?"
old_head=$(git -C "$old_dir" rev-parse HEAD) || fail "old-dir ${old_dir} is not a git checkout."
new_head=$(git -C "$new_dir" rev-parse HEAD) || fail "new-dir ${new_dir} is not a git checkout."
[ "$old_head" = "$base_sha" ] || fail "old-dir is at ${old_head}, expected the PR base ${base_sha}."
[ "$new_head" = "$new_sha" ] || fail "new-dir is at ${new_head}, expected the commit under test ${new_sha}."
old_abs=$(cd "$old_dir" && pwd -P) || fail "cannot resolve ${old_dir}."
new_abs=$(cd "$new_dir" && pwd -P) || fail "cannot resolve ${new_dir}."
case "$old_abs/" in "$new_abs"/*) fail "the base checkout ${old_abs} lies inside the tree under test." ;; esac
[ ! -e "$new_abs/.sdk-infra" ] || fail "the sdk-infra helper checkout was left in the tree under test."
echo "selftest: base checkout ${old_head} and head ${new_head} as expected."

# 2. Label re-evaluation.
[ "${API_COMPAT_APPROVED:-}" = "$expect_approved" ] \
  || fail "policy saw approved='${API_COMPAT_APPROVED:-}', expected '${expect_approved}' from the PR labels."
echo "selftest: approved=${expect_approved} as on this event."

# 3. The real comparator.
fixtures="$new_abs/tests/fixtures/api-compat/js"
[ -d "$fixtures/$case_name" ] || fail "unknown case '${case_name}'."
[ -f "$sdk_dir/scripts/api-compat.ts" ] || fail "JS SDK comparator not found in ${sdk_dir}."
rc=0
npm --prefix "$sdk_dir" run -s api-compat -- \
  --baseline "$fixtures/baseline" --current "$fixtures/$case_name" || rc=$?

case "$case_name:$rc" in
  compatible:0) exit 0 ;;
  breaking:1)
    if [ "$expect_approved" = true ]; then exit 1; fi
    echo "selftest: the comparator reported the expected breaks; without the label the policy would fail here."
    exit 0 ;;
  *) fail "case '${case_name}': unexpected comparator exit ${rc}." ;;
esac
