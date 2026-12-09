"""
Tracked Indian ASNs. Verified live via RIPEstat as-overview on 2026-07-11 --
all currently announced. BGP-level tracking doesn't depend on RIPE Atlas
probe hosting, so this covers Vodafone Idea even though no RIPE Atlas probe
exists for it anywhere in India (a gap in the earlier route-mapper project).
"""

TRACKED_ASNS = {
    24560: "Bharti Airtel Ltd",
    9498: "Bharti Airtel Ltd (secondary block)",
    55836: "Reliance Jio Infocomm Ltd",
    9829: "BSNL / National Internet Backbone",
    24309: "ACT Fibernet (Atria Convergence Technologies)",
    55410: "Vodafone Idea Ltd",
    4755: "Tata Communications Ltd (VSNL)",
    9583: "Sify Limited",
    24186: "RailTel Corporation of India Ltd",
}

# ASNs run by the same company. One announcing the other's space is internal
# traffic engineering, not a hijack -- found live: AS24560 originates /24s
# out of AS9498's blocks (and vice versa) all day. AS45609 is Airtel's
# mobile network (BHARTI-MOBILITY-AS-AP); it isn't tracked itself, but it
# announces /24s inside AS24560's space and was being flagged as a warning.
#
# Tata Communications: three weeks of CI captures (19 Nov to 9 Dec 2026) found
# 21 of 52 flags were Tata's own other networks announcing inside AS4755's
# space, all ROA-authorised: AS10199 (TATA-AS, Tata Communications Ltd),
# AS18066 (Tata Communications Lanka) and AS6453 (Tata's global backbone).
# Holders confirmed with RIPEstat as-overview on 2026-12-10.
SIBLING_GROUPS = [
    {24560, 9498, 45609},          # Bharti Airtel
    {4755, 6453, 10199, 18066},    # Tata Communications
]


def same_org(a, b):
    return a == b or any(a in g and b in g for g in SIBLING_GROUPS)
