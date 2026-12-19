FROM alpine:3.23
RUN apk add --no-cache iproute2 iproute2-tc socat
COPY netem-proxy.sh /usr/local/bin/netem-proxy
ENTRYPOINT ["/bin/sh", "/usr/local/bin/netem-proxy"]
