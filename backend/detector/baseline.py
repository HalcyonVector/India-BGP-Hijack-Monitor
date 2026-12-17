"""
Builds the 'expected' baseline: which prefixes each tracked Indian ASN
currently announces, via RIPEstat's free announced-prefixes endpoint.
Re-run periodically (e.g. daily) to keep the baseline current -- ISPs add/
retire prefixes over time, and a stale baseline would generate false
'hijack' alerts for legitimate new announcements.

RIPEstat has slow spells where one network's request times out several times
in a row (on 2026-12-17 that cost a whole capture run). So networks that fail
get a second pass after a pause, and:
  --cache FILE      remembers each network's last good prefix list
  --allow-cached    uses that list (up to 7 days old) for a network that
                    still fails. Not for the daily baseline job: it records
                    the day's counts, and an old list isn't today's count.
"""
import argparse
import json
import sys
import time
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).parent.parent.parent))
from backend.detector.targets import TRACKED_ASNS
from db import store

RIPESTAT_URL = "https://stat.ripe.net/data/announced-prefixes/data.json"
MAX_ATTEMPTS = 4
SECOND_PASS_WAIT = 45
CACHE_MAX_AGE = 7 * 86400


def fetch_announced_prefixes(asn, attempts=MAX_ATTEMPTS):
    for attempt in range(1, attempts + 1):
        try:
            resp = requests.get(RIPESTAT_URL, params={"resource": f"AS{asn}"}, timeout=45)
            resp.raise_for_status()
            prefixes = [p["prefix"] for p in resp.json().get("data", {}).get("prefixes", [])]
            if not prefixes:
                # None of these networks ever announces nothing. Storing an
                # empty list would make the detector ignore its whole space.
                raise requests.exceptions.RequestException("empty prefix list")
            return prefixes
        except requests.exceptions.RequestException as e:
            if attempt == attempts:
                raise
            backoff = 2 ** attempt
            print(f"  AS{asn}: {e} (attempt {attempt}/{attempts}, retrying in {backoff}s)", flush=True)
            time.sleep(backoff)


def read_cache(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def build_baseline(cache_path=None, allow_cached=False, second_pass_wait=SECOND_PASS_WAIT):
    """Returns (total prefixes stored, [ASNs with no usable list])."""
    store.init_db()
    conn = store.get_connection()
    cache = read_cache(cache_path) if cache_path else {}
    total = 0

    def save(asn, prefixes, note=""):
        nonlocal total
        store.replace_baseline(conn, asn, prefixes)
        conn.commit()
        total += len(prefixes)
        print(f"  AS{asn} ({TRACKED_ASNS[asn]}): {len(prefixes)} prefixes{note}", flush=True)

    def fetch_all(asns, attempts):
        failed = []
        for asn in asns:
            try:
                prefixes = fetch_announced_prefixes(asn, attempts)
            except requests.exceptions.RequestException as e:
                print(f"  AS{asn} ({TRACKED_ASNS[asn]}): FAILED after {attempts} attempts -- {e}", flush=True)
                failed.append(asn)
                continue
            save(asn, prefixes)
            cache[str(asn)] = {"fetched_at": int(time.time()), "prefixes": prefixes}
            time.sleep(0.5)  # be polite to the free API
        return failed

    try:
        failed = fetch_all(TRACKED_ASNS, MAX_ATTEMPTS)
        if failed:
            print(f"Second pass for {failed} in {second_pass_wait}s...", flush=True)
            time.sleep(second_pass_wait)
            failed = fetch_all(failed, 2)
        if allow_cached:
            for asn in list(failed):
                entry = cache.get(str(asn))
                age = time.time() - entry["fetched_at"] if entry else None
                if age is not None and age <= CACHE_MAX_AGE:
                    save(asn, entry["prefixes"], f" (saved copy, {age / 3600:.0f}h old)")
                    failed.remove(asn)
        if cache_path and cache:
            Path(cache_path).parent.mkdir(parents=True, exist_ok=True)
            Path(cache_path).write_text(json.dumps(cache, separators=(",", ":")), encoding="utf-8")
    finally:
        conn.close()
    return total, failed


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build the prefix baseline from RIPEstat.")
    parser.add_argument("--cache", help="file holding each network's last good prefix list")
    parser.add_argument("--allow-cached", action="store_true",
                        help="use the saved list for a network RIPEstat can't serve right now")
    args = parser.parse_args()
    n, failed = build_baseline(args.cache, args.allow_cached)
    print(f"Baseline built: {n} total prefixes across {len(TRACKED_ASNS) - len(failed)} tracked ASNs.")
    if failed:
        print(f"Failed to fetch {len(failed)} ASN(s) after retries: {failed}")
        sys.exit(1)
