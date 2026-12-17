# iob-docker-agent

Updates the image of an ioBroker container when you ask for it in ioBroker admin.

A container cannot replace its own image: that takes stopping it and creating it again, from outside. The agent runs
next to ioBroker on the Docker host, in a container of its own with access to the Docker socket. When you click
"Update container" in admin, js-controller asks the agent, and the agent pulls the new image of the same tag, creates
the container again with the same settings and starts it. If ioBroker does not come up in the new container, the agent
starts the old one again.

## Requirements

- the official ioBroker image (`iobroker/iobroker` or `buanet/iobroker`)
- js-controller 8.1 or newer in the container: it creates the mailbox the agent and ioBroker talk through
- Docker 20.10 or newer on the host

## Installation

Add the agent to the `docker-compose.yml` of ioBroker:

```yaml
services:
    iobroker:
        image: iobroker/iobroker:latest
        # ... as before

    iob-docker-agent:
        image: ghcr.io/iobroker/docker-agent:latest
        container_name: iob-docker-agent
        restart: unless-stopped
        volumes:
            - /var/run/docker.sock:/var/run/docker.sock
        read_only: true
        cap_drop: [ALL]
        security_opt: [no-new-privileges:true]
```

Or with `docker run`:

```bash
docker run -d --name iob-docker-agent --restart unless-stopped \
    -v /var/run/docker.sock:/var/run/docker.sock \
    --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    ghcr.io/iobroker/docker-agent:latest
```

The agent needs no port and no network: it works with `bridge`, `host`, `macvlan` and `ipvlan` alike. On Synology,
QNAP, Unraid or Portainer, create the container with the same image and the same volume.

`docker logs iob-docker-agent` shows what it does. A few seconds after the start it reports
`iobroker: serving the mailbox of container ...` for every ioBroker container. Admin then shows the button
"Update container" for the host.

## Settings

All settings are environment variables of the agent container; none is needed.

| Variable                    | Default                                                       | Meaning                                                                                                    |
| --------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `IOB_CONTAINERS`            |                                                               | Names of the containers to serve, comma separated. Empty: every container of one of the `IOB_IMAGES`.      |
| `IOB_IMAGES`                | `iobroker/iobroker`, `buanet/iobroker`, `ghcr.io/buanet/iobroker` | Repositories whose containers are served when `IOB_CONTAINERS` is empty.                                   |
| `IOB_CHECK_HOURS`           | `6`                                                           | How often the registry is asked for a newer image.                                                         |
| `IOB_START_TIMEOUT_MINUTES` | `20`                                                          | How long ioBroker may need to start in the new container before the old one is started again.            |
| `IOB_STOP_TIMEOUT_SECONDS`  | `120`                                                         | How long ioBroker gets to stop. A longer stop timeout of the container counts.                             |
| `IOB_REMOVE_OLD_IMAGE`      | `true`                                                        | Remove the old image after a successful update, if no other container uses it.                            |
| `IOB_POLL_SECONDS`          | `5`                                                           | How often the agent looks for a request.                                                                   |
| `IOB_MAILBOX_DIR`           | `/opt/iobroker/iobroker-data/docker-agent`                    | The mailbox in the container.                                                                              |
| `IOB_LOG_LEVEL`             | `info`                                                        | `debug`, `info`, `warn` or `error`.                                                                        |
| `DOCKER_HOST`               | `unix:///var/run/docker.sock`                                 | Where the Docker API is, e.g. `tcp://docker-socket-proxy:2375`.                                            |

## What an update does

1. Pulls the image of the tag the container was created with, e.g. `iobroker/iobroker:latest`. If that is the image
   the container runs, nothing else happens.
2. Stops the container, so ioBroker shuts down as usual, and renames it to `<name>-iob-old`.
3. Creates a new container with the same name and settings from the new image, and starts it.
4. Waits until js-controller has started in it (at most `IOB_START_TIMEOUT_MINUTES`).
5. Removes the old container and, by default, the old image.

If the new container stops, keeps restarting, is unhealthy or js-controller does not start in time, the agent removes
the new container and starts the old one again under its name.

**Kept:** name, host name, environment variables you set, volumes and binds, the anonymous volume of `/opt/iobroker`
(if you started the container without a volume), port mappings, devices (e.g. USB sticks), networks with static
addresses and, in `macvlan` and `ipvlan` networks, the MAC address, restart policy, labels (also the ones of Docker
Compose: `docker compose up` later recognises the container).

**Taken from the new image:** what the old image set and you did not change: its variables such as `VERSION` and
`BUILD`, entry point, command, working directory and health check.

**Not updated:** containers started with `--rm`, tasks of Docker Swarm services and containers created from an image
ID or a digest (`iobroker/iobroker@sha256:...`) instead of a tag. The agent reports why.

Make a backup before an update; admin offers to. When the new image brings a new major version of Node.js, the start
in the new container compiles the native modules of the adapters again. Should the old container be started again
after that, those modules do not fit its Node.js any more.

## Security

Access to the Docker socket is root access to the host. So the agent does as little as it can:

- It offers nothing but "look for a newer image" and "update this container to the newest image of its tag". It takes
  no image name, no parameter and runs no command in a container.
- It serves only the containers of the ioBroker images (or the ones in `IOB_CONTAINERS`).
- It opens no port. ioBroker and the agent talk through files in a directory of the ioBroker container, which the
  agent reads and writes through the Docker API. Whoever can write there can already do everything ioBroker can.
- It has no runtime dependencies besides Node.js.

To limit the API, run the agent behind [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) with
`CONTAINERS=1`, `IMAGES=1`, `NETWORKS=1`, `DISTRIBUTION=1`, `POST=1`, `ALLOW_START=1`, `ALLOW_STOP=1` and set
`DOCKER_HOST=tcp://docker-socket-proxy:2375`. Creating and removing containers still has to be allowed.

## The mailbox

The directory `iobroker-data/docker-agent` in the ioBroker container. js-controller creates it; the agent ignores
containers without it.

| File              | Written by    | Content                                                                    |
| ----------------- | ------------- | -------------------------------------------------------------------------- |
| `agent.json`      | agent         | version of the agent, the image of the container, if a newer one is there  |
| `request.json`    | js-controller | `{"protocol": 1, "id": "...", "command": "update" or "check", "ts": ...}`  |
| `status.json`     | agent         | the steps of the last request, its result and the last lines of the log    |
| `controller.json` | js-controller | when js-controller started; tells the agent that the new container works   |
| `image.json`      | agent         | for the agent itself: the settings of the image the container runs        |

The agent writes `agent.json` when its content changes and at least once an hour, so a container on an SD card is not
written to every few seconds. It keeps `image.json` because the containerd image store of Docker forgets an image as
soon as its tag points to a newer one; the agent needs its settings to tell them from the ones you gave. The types are in [src/protocol.ts](src/protocol.ts).

## Development

```bash
npm ci
npm run check   # TypeScript
npm run lint
npm test        # unit tests, against an in-memory Docker API
DOCKER_INTEGRATION=1 npm run test:integration   # the agent image against a real Docker
```

The integration test starts a local registry on port 5000, builds a fake ioBroker image in three versions (the last one
does not start) and checks the update, the kept data and the rollback.

## Changelog

<!--
	Placeholder for the next version (at the beginning of the line):
	### **WORK IN PROGRESS**
-->

### **WORK IN PROGRESS**

- (@GermanBluefox) First version: update to the newest image of the tag, with rollback; mailbox protocol 1

## License

MIT License

Copyright (c) 2026 bluefox

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
