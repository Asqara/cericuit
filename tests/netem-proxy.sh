#!/bin/sh
set -eu
tc qdisc add dev eth0 root netem delay "${ONE_WAY_DELAY_MS:-150}ms" "${JITTER_MS:-6}ms" loss "${PACKET_LOSS_PERCENT:-3}%"
exec socat TCP-LISTEN:8787,reuseaddr,fork,backlog=128 "TCP:${UPSTREAM:?Set the test app hostname and port}"
