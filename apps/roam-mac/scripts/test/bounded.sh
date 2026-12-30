# shellcheck shell=bash
# shellcheck disable=SC2154 # lib.sh's variables ($scratch): test-scripts.sh sources it first
# scripts/bounded: rejects zero, leading-zero, negative, and non-numeric timeouts; runs valid commands and kills
# commands that exceed their bound with exit 124.

test_invalid_timeouts_are_refused() {
	local bad
	for bad in 0 00 05 -1 abc ""; do
		expect_failure "usage: bounded <seconds> <command>" scripts/bounded "$bad" /usr/bin/true
	done
}

test_positive_timeout_runs_and_enforces_deadline() {
	local status=0 said
	expect_success scripts/bounded 5 /usr/bin/true >/dev/null
	said="$(scripts/bounded 1 /bin/sleep 10 2>&1)" || status=$?
	[ "$status" = 124 ] || fail "expected exit 124, got $status: $said"
	grep -qF "ran longer than 1 s and was killed" <<<"$said" || fail "unexpected message: $said"
}
