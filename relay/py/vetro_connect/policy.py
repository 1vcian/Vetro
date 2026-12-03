"""Destination policy of the network gateway (ADR 0048, ADR 0050).

Only TCP 80 and 443, only public IPv4 unicast addresses, checked on the
address the gateway is about to connect to, after any name resolution. A
port of relay/src/policy.mjs with the same ranges. On the user's own
computer this is what keeps a page from reaching the router and the local
network through the gateway.
"""

from __future__ import annotations

import re
import socket
import sys
import threading
import time
from typing import Collection, FrozenSet, Optional

ALLOWED_PORTS = (80, 443)

#: Rejected IPv4 ranges: (first address, prefix length, why).
BLOCKED = (
    ("0.0.0.0", 8, "this network"),
    ("10.0.0.0", 8, "private"),
    ("100.64.0.0", 10, "shared address space (CGNAT, some cloud metadata)"),
    ("127.0.0.0", 8, "loopback"),
    ("169.254.0.0", 16, "link-local (cloud metadata 169.254.169.254)"),
    ("172.16.0.0", 12, "private"),
    ("192.0.0.0", 24, "IETF protocol assignments"),
    ("192.0.2.0", 24, "documentation"),
    ("192.88.99.0", 24, "6to4 relay anycast"),
    ("192.168.0.0", 16, "private"),
    ("198.18.0.0", 15, "benchmarking (the sinkhole's fake addresses)"),
    ("198.51.100.0", 24, "documentation"),
    ("203.0.113.0", 24, "documentation"),
    ("224.0.0.0", 4, "multicast"),
    ("240.0.0.0", 4, "reserved and broadcast"),
)

# ASCII digits only (`\d` would also take other scripts' digits).
_IPV4_RE = re.compile(r"([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})")


def parse_ipv4(s: object) -> Optional[int]:
    """Dotted IPv4 to u32, or None if it is not exactly four decimal octets."""
    if not isinstance(s, str):
        return None
    m = _IPV4_RE.fullmatch(s)
    if not m:
        return None
    v = 0
    for part in m.groups():
        # No leading zeros: "010" is octal for some parsers.
        if len(part) > 1 and part[0] == "0":
            return None
        o = int(part)
        if o > 255:
            return None
        v = v * 256 + o
    return v


def _ranges():
    out = []
    for base, length, why in BLOCKED:
        mask = 0 if length == 0 else (0xFFFFFFFF << (32 - length)) & 0xFFFFFFFF
        out.append((parse_ipv4(base) & mask, mask, why))
    return tuple(out)


_RANGES = _ranges()


def address_blocked(ip: object) -> Optional[str]:
    """Why the address is not allowed, or None if it is a public unicast address."""
    v = parse_ipv4(ip)
    if v is None:
        return "not an IPv4 address"
    for net, mask, why in _RANGES:
        if v & mask == net:
            return why
    return None


def port_allowed(port: object) -> bool:
    return port in ALLOWED_PORTS


def check_destination(ip: object, port: object, own: Collection[str] = ()) -> Optional[str]:
    """The REFUSED reason for a destination, or None if it may be connected
    to. `own`: this computer's own addresses (own_addresses), refused too."""
    if not port_allowed(port):
        return "port"
    if address_blocked(ip) is not None or ip in own:
        return "address"
    return None


def parse_fib_trie(text: str) -> FrozenSet[str]:
    """The local addresses in Linux's /proc/net/fib_trie (each "|-- a.b.c.d"
    followed by "/32 host LOCAL")."""
    found = set()
    last = None
    for line in text.splitlines():
        m = re.search(r"\|-- ([0-9.]+)$", line)
        if m:
            last = m.group(1)
        elif last and "/32 host LOCAL" in line:
            found.add(last)
    return frozenset(a for a in found if parse_ipv4(a) is not None)


def local_addresses() -> FrozenSet[str]:
    """This computer's own IPv4 addresses, as far as the standard library can
    tell: the default route's source address (a UDP socket connected without
    sending anything), the host name's addresses (all interfaces on
    Windows), and on Linux every local address of the routing table. A
    computer with a public IPv4 address on an interface would otherwise let
    the guest reach its own services listening on 0.0.0.0."""
    found = set()
    for probe in ("1.1.1.1", "8.8.8.8"):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect((probe, 53))
                found.add(s.getsockname()[0])
        except OSError:
            pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            found.add(info[4][0])
    except (OSError, UnicodeError):
        pass
    if sys.platform.startswith("linux"):
        try:
            with open("/proc/net/fib_trie", encoding="ascii", errors="replace") as f:
                found |= parse_fib_trie(f.read())
        except OSError:
            pass
    return frozenset(a for a in found if parse_ipv4(a) is not None)


#: Interfaces change (a laptop changes network): the addresses are read
#: again in the background after this long (s).
OWN_TTL_S = 60.0
_own = {"addresses": frozenset(), "at": None, "busy": False}
_own_lock = threading.Lock()


def refresh_own_addresses() -> FrozenSet[str]:
    """Reads this computer's addresses now (blocking: a host name lookup)."""
    addresses = local_addresses()
    with _own_lock:
        _own.update(addresses=addresses, at=time.monotonic(), busy=False)
    return addresses


def own_addresses() -> FrozenSet[str]:
    """This computer's addresses as last read; never blocks: when they are
    old, they are read again on another thread."""
    with _own_lock:
        stale = _own["at"] is None or time.monotonic() - _own["at"] >= OWN_TTL_S
        if stale and not _own["busy"]:
            _own["busy"] = True
            threading.Thread(target=refresh_own_addresses, name="vetro-addresses", daemon=True).start()
        return _own["addresses"]
