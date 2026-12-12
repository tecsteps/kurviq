// Which IP addresses the tabs proxy may connect to: only public unicast ones.
// Everything special-purpose is refused (RFC 6890 and the IANA special-purpose
// registries): private, loopback, link-local (the cloud metadata service),
// CGNAT, multicast, reserved, documentation, benchmarking, and every IPv6 form
// that embeds or translates an IPv4 address (mapped, NAT64, 6to4, Teredo), so
// no IPv4 range can come back in through IPv6.
import { BlockList, isIP } from "node:net";

/** IPv4 ranges that are not public unicast */
const V4 = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], // NOSONAR S1313: refused ranges, never connected to
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], // NOSONAR S1313: refused ranges, never connected to
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], // NOSONAR S1313: refused ranges, never connected to
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4], // NOSONAR S1313: refused ranges (multicast, reserved, broadcast)
];

/** IPv6 ranges that are not public unicast (or embed IPv4) */
const V6 = [
  // unspecified, loopback, IPv4-mapped, IPv4-compatible
  ["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["::", 96], // NOSONAR S1313: refused ranges, never connected to
  // NAT64 (both), discard
  ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], // NOSONAR S1313: refused ranges, never connected to
  // IETF assignments incl. Teredo, documentation, 6to4
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20], // NOSONAR S1313: refused ranges, never connected to
  // ULA, link-local, site-local, multicast
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], // NOSONAR S1313: refused ranges, never connected to
];

// one list per family: Node's BlockList also matches IPv4 addresses against IPv6 rules
// (as ::ffff:a.b.c.d), so a single list with ::ffff:0:0/96 would refuse every IPv4 address
const refusedV4 = new BlockList();
const refusedV6 = new BlockList();
for (const [network, prefix] of V4) refusedV4.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of V6) refusedV6.addSubnet(network, prefix, "ipv6");

/** the address (as `dns.lookup` returns it) is a public unicast address */
export const isPublicAddress = (address) => {
  if (typeof address !== "string") return false;
  const family = isIP(address);
  try {
    if (family === 4) return !refusedV4.check(address, "ipv4");
    // an IPv6 address with a zone (fe80::1%eth0) is link-local by definition
    if (family === 6) return !address.includes("%") && !refusedV6.check(address, "ipv6");
  } catch {
    // an address BlockList can't parse is not one to connect to
  }
  return false;
};
