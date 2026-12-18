#!/bin/sh
# Wireshark's own TLS decryption of a pcapng whose Decryption Secrets Block
# holds the key log (ADR 0092), in the container of check.sh:
#   tls-check.sh FILE.pcapng
# Lines produced:
#   TSHARK-REQUEST method uri   HTTP requests decoded inside TLS
#   TSHARK-RESPONSE code        HTTP responses decoded inside TLS
#   TSHARK-RESPONSE-STREAM n code   the TCP stream of each decoded response
#   TSHARK-END n frame src flags alert  how each stream ends: its FIN and RST
#                               segments, and its TLS alerts (close_notify)
#   FOLLOW n <line>             tshark's YAML follow of TCP stream n
#                               (follow,tls,yaml): the peers with their
#                               host and port, and each packet's peer and
#                               decrypted data in base64. YAML, not raw:
#                               it names the peer of every chunk.
set -eu
# Wireshark's TCP reassembly with out-of-order segments allowed: without it,
# tshark (4.2 and 4.4) sometimes stops a TLS stream after its first 16 KiB
# record although the capture has every segment once and in order (seen on
# a capture of run 50400936410: 16 384 bytes of 51 045 without the option,
# all with it). Users opening the file in Wireshark need the same setting
# (docs/user/https.md).
IMAGE="${VETRO_ANALYSIS_IMAGE:-vetro-analysis-tools:latest}"
here="$(cd "$(dirname "$0")" && pwd)"
if [ $# -ne 1 ]; then
  echo "usage: $0 FILE.pcapng" >&2
  exit 2
fi
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker build -q -t "$IMAGE" "$here" >&2
fi
pcap_dir="$(cd "$(dirname "$1")" && pwd -P)"
pcap="$pcap_dir/$(basename "$1")"
# shellcheck disable=SC2016
exec docker run --rm -i -v "$pcap_dir:$pcap_dir:ro" -e PCAP="$pcap" "$IMAGE" sh -eu -c '
ts() { tshark -o tcp.reassemble_out_of_order:TRUE "$@"; }
ts -n -r "$PCAP" -Y http.request -T fields -e http.request.method -e http.request.uri \
  | sed "s/^/TSHARK-REQUEST /; s/\t/ /"
ts -n -r "$PCAP" -Y http.response -T fields -e http.response.code | sed "s/^/TSHARK-RESPONSE /"
ts -n -r "$PCAP" -Y http.response -T fields -e tcp.stream -e http.response.code \
  | sed "s/^/TSHARK-RESPONSE-STREAM /; s/\t/ /g"
ts -n -r "$PCAP" -Y "tcp.flags.fin == 1 || tcp.flags.reset == 1 || tls.alert_message" -T fields \
  -e tcp.stream -e frame.number -e ip.src -e tcp.flags.str -e tls.alert_message.desc \
  | sed "s/^/TSHARK-END /; s/\t/ /g"
last=$(ts -n -r "$PCAP" -Y tcp -T fields -e tcp.stream | sort -n | tail -n 1)
[ -n "$last" ] || exit 0
for i in $(seq 0 "$last"); do
  ts -n -r "$PCAP" -q -z "follow,tls,yaml,$i" | sed "s/^/FOLLOW $i /"
done
'
