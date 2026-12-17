#!/bin/sh
# Start of the fake ioBroker image
MAILBOX=/opt/iobroker/iobroker-data/docker-agent
mkdir -p "$MAILBOX"
chown -R 1000:1000 /opt/iobroker

if [ "$(cat /mode)" = "broken" ]; then
    echo "This image is broken on purpose"
    exit 1
fi

touch /tmp/running
# js-controller writes controller.json when it has started (ms since epoch; rounded up to the next second)
STARTED="$(($(date +%s) + 1))000"
su iobroker -s /bin/sh -c "printf '{\"protocol\":1,\"started\":%s,\"version\":\"fake\"}' $STARTED > $MAILBOX/controller.json"
echo "Started version $VERSION"

trap 'echo "Stopping"; exit 0' TERM INT
while true; do
    sleep 1 &
    wait $!
done
