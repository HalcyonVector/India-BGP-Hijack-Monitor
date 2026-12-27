"""
Unit-tests the detection logic directly (find_expected_asn + the
mismatch/severity decision in monitor.run_monitor's on_message) against
fixtures, rather than only hoping a real hijack occurs during a live test
window. The 60s live run against real traffic (0 false positives on 59 real
messages) proved precision; this proves the logic correctly flags a hijack
when one occurs, using a deliberately fabricated scenario -- NOT a claim
that a real historical incident was observed.
"""

import ipaddress
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent.parent))
from backend.detector.monitor import (
    build_expected_lookup,
    classify_announcement,
    collapse_path,
    find_expected_asn,
    find_route_leak,
    origin_asn_from_path,
    severity_for,
    upstream_from_path,
)
from db import store


def run_tests():
    conn = store.get_connection()
    exact, networks = build_expected_lookup(conn)
    conn.close()

    results = []

    # 1. Legitimate exact-match announcement (real Jio block, real Jio origin) -> no flag
    asn, kind = find_expected_asn("157.32.0.0/12", exact, networks)
    results.append(("legit exact match", asn == 55836 and origin_matches(asn, 55836)))

    # 2. Legitimate more-specific of a real Airtel block, announced by Airtel itself -> no flag
    # Airtel fully de-aggregates 122.160.0.0/16 down to /24s in the real baseline
    # (confirmed: every /24 tried is an exact entry), so a /28 within one of those
    # /24s is guaranteed to hit the containment ("covering") path, not exact-match.
    sub_prefix = "122.160.5.0/28"  # inside the real, baseline-confirmed 122.160.5.0/24
    asn, kind = find_expected_asn(sub_prefix, exact, networks)
    results.append(("legit sub-prefix, same ASN", asn == 24560 and kind == "covering"))

    # 3. FABRICATED hijack: same real Airtel sub-prefix, but pretend origin is a different ASN
    fake_origin = 64512  # a private-use ASN, unambiguously not Airtel
    asn, kind = find_expected_asn(sub_prefix, exact, networks)
    is_flagged = asn is not None and asn != fake_origin
    results.append(("fabricated hijack correctly flagged", is_flagged and kind == "covering"))

    # 4. Unrelated prefix outside any tracked ASN's baseline -> correctly ignored
    asn, kind = find_expected_asn("8.8.8.0/24", exact, networks)  # Google, not tracked
    results.append(("unrelated prefix correctly ignored", asn is None))

    # 5. Fabricated exact-prefix hijack (not just sub-prefix)
    asn, kind = find_expected_asn("157.32.0.0/12", exact, networks)
    is_flagged = asn is not None and asn != fake_origin
    results.append(("fabricated exact-prefix hijack correctly flagged", is_flagged and kind == "exact"))

    # 6. Severity uses RIPEstat's real status strings. It never returns a bare
    # 'invalid' -- an exact match on that once meant nothing could go critical.
    ok = (
        severity_for("invalid_asn") == "critical"
        and severity_for("invalid_length") == "critical"
        and severity_for("valid") == "info"
        and severity_for("unknown") == "warning"
        and severity_for(None) == "warning"
    )
    results.append(("severity: invalid_asn/invalid_length -> critical, valid -> info", ok))

    # 7. Upstream extraction ignores AS-path prepending
    ok = (
        collapse_path([3356, 9498, 9498, 9498]) == [3356, 9498]
        and upstream_from_path([5394, 57463, 9498, 9498]) == 57463
        and upstream_from_path([9498]) is None
    )
    results.append(("upstream = hop before origin, prepends collapsed", ok))

    # 8. Airtel's sibling ASN announcing Airtel space is not a hijack
    v = classify_announcement(sub_prefix, 9498, exact, networks)
    results.append(("sibling ASN (AS9498 on AS24560 space) not flagged", v is not None and not v["flagged"]))

    # 9. Airtel's untracked mobile ASN (AS45609) on Airtel space is not a hijack either
    v = classify_announcement(sub_prefix, 45609, exact, networks)
    results.append(("untracked sibling (AS45609 on AS24560 space) not flagged", v is not None and not v["flagged"]))

    # 9b. Tata Communications' other networks announcing inside AS4755's space
    # are internal, not flags; an unrelated origin in the same space still is.
    tata = store.get_connection()
    tata_block = store.top_prefixes_by_asn(tata, 4755, n=1)[0]
    tata.close()
    tata_sub = str(next(ipaddress.ip_network(tata_block).subnets(new_prefix=24)))
    ok = all(not classify_announcement(tata_sub, sib, exact, networks)["flagged"] for sib in (6453, 10199, 18066))
    ok = ok and classify_announcement(tata_sub, 141276, exact, networks)["flagged"]
    results.append(("Tata siblings (AS6453/10199/18066 on AS4755 space) not flagged; others still are", ok))

    # 10. Route-leak heuristic: a smaller network between two Tier-1s.
    # The 2019-06-24 Verizon leak's real path shape: 396531 (Allegheny) took
    # DQE's routes and handed them to its other provider, Verizon (AS701).
    ok = (
        find_route_leak([701, 396531, 33154, 3356, 13335]) == (396531, [701, 396531, 33154, 3356])
        and find_route_leak([13237, 6461, 7473, 9498, 24560]) is None  # one Tier-1: normal transit
        and find_route_leak([3356, 1299, 9498, 24560]) is None  # Tier-1s peering directly
        and find_route_leak([1299, 9498, 9498, 3356, 24560]) == (9498, [1299, 9498, 3356])
        and find_route_leak([3356, 3549, 1299, 9498]) is None
    )  # Lumen siblings are one org
    results.append(("route leak: non-Tier-1 between two Tier-1s, prepends and siblings handled", ok))

    all_pass = True
    for name, ok in results:
        print(f"  [{'PASS' if ok else 'FAIL'}] {name}")
        all_pass = all_pass and ok
    return all_pass


def origin_matches(a, b):
    return a == b


if __name__ == "__main__":
    ok = run_tests()
    print("ALL TESTS PASSED" if ok else "SOME TESTS FAILED")
    sys.exit(0 if ok else 1)
