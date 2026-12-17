# An image that behaves like the official ioBroker image where the agent depends on it: a volume /opt/iobroker,
# a health check, and a "js-controller" that creates the mailbox and writes controller.json when it has started.
FROM alpine:3.21
ARG VERSION=1
ARG MODE=ok
ENV VERSION=${VERSION} BUILD=test
LABEL org.opencontainers.image.version=${VERSION}
RUN adduser -D -u 1000 iobroker && echo "${MODE}" > /mode
COPY start.sh /start.sh
VOLUME /opt/iobroker
HEALTHCHECK --interval=2s --timeout=2s --retries=3 CMD test -f /tmp/running
ENTRYPOINT ["/bin/sh", "/start.sh"]
