import http from 'node:http';

import type {
    ContainerInspect,
    ContainerSummary,
    CreateContainerBody,
    EndpointSettings,
    ImageInspect,
    NetworkInspect,
} from './dockerTypes.js';

/** Where the Docker Engine API is */
export interface DockerConnection {
    /** Unix socket, e.g. `/var/run/docker.sock` */
    socketPath?: string;
    /** Host of a TCP connection, e.g. a docker-socket-proxy */
    host?: string;
    /** Port of a TCP connection */
    port?: number;
}

/** An answer of the Docker API that is not a success */
export class DockerApiError extends Error {
    /** The HTTP status code */
    readonly statusCode: number;

    /**
     * @param message what Docker said
     * @param statusCode the HTTP status code
     */
    constructor(message: string, statusCode: number) {
        super(message);
        this.name = 'DockerApiError';
        this.statusCode = statusCode;
    }
}

/** Status of a path in a container (`HEAD /containers/{id}/archive`) */
export interface PathStat {
    /** File name */
    name: string;
    /** Size in bytes */
    size: number;
    /** Go file mode; bit 31 is set for a directory */
    mode: number;
    /** Modification time, ISO 8601 */
    mtime: string;
}

/** The answer of `GET /distribution/{name}/json` */
export interface DistributionInspect {
    /** The manifest (list) of the reference in the registry */
    Descriptor: {
        /** Digest, `sha256:...` */
        digest: string;
    };
}

/** The answer of `GET /version` */
export interface VersionInfo {
    /** Docker version */
    Version: string;
    /** Highest API version */
    ApiVersion: string;
    /** Operating system */
    Os?: string;
    /** Architecture */
    Arch?: string;
}

interface RawResponse {
    statusCode: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
}

interface RequestOptions {
    /** A JSON body, or raw bytes */
    body?: unknown;
    /** Content type of raw bytes */
    contentType?: string;
    /** Inactivity timeout */
    timeoutMs?: number;
}

/**
 * Reads where the Docker API is from DOCKER_HOST
 *
 * @param value DOCKER_HOST, e.g. `unix:///var/run/docker.sock` or `tcp://docker-proxy:2375`
 */
export function parseDockerHost(value: string | undefined): DockerConnection {
    if (!value) {
        return { socketPath: '/var/run/docker.sock' };
    }
    if (value.startsWith('unix://')) {
        return { socketPath: value.slice('unix://'.length) };
    }
    if (value.startsWith('tcp://') || value.startsWith('http://')) {
        const url = new URL(value.replace(/^tcp:/, 'http:'));
        return { host: url.hostname, port: url.port ? Number(url.port) : 2375 };
    }
    throw new Error(`DOCKER_HOST "${value}" is not supported: use unix:///path/to/docker.sock or tcp://host:port`);
}

/** A minimal client of the Docker Engine API, without dependencies */
export class DockerApi {
    readonly #connection: DockerConnection;
    readonly #timeoutMs: number;

    /**
     * @param connection where the API is
     * @param timeoutMs inactivity timeout of one request
     */
    constructor(connection: DockerConnection, timeoutMs = 60_000) {
        this.#connection = connection;
        this.#timeoutMs = timeoutMs;
    }

    /**
     * Sends one request and collects the answer
     *
     * @param method HTTP method
     * @param path path with query
     * @param options body and timeout
     */
    request(method: string, path: string, options: RequestOptions = {}): Promise<RawResponse> {
        const payload =
            options.body === undefined
                ? undefined
                : Buffer.isBuffer(options.body)
                  ? options.body
                  : Buffer.from(JSON.stringify(options.body));
        const headers: http.OutgoingHttpHeaders = { Host: 'docker' };
        if (payload) {
            headers['Content-Type'] = options.contentType ?? 'application/json';
            headers['Content-Length'] = payload.length;
        }
        return new Promise((resolve, reject) => {
            const request = http.request(
                {
                    socketPath: this.#connection.socketPath,
                    host: this.#connection.socketPath ? undefined : this.#connection.host,
                    port: this.#connection.socketPath ? undefined : this.#connection.port,
                    method,
                    path,
                    headers,
                },
                response => {
                    const chunks: Buffer[] = [];
                    response.on('data', (chunk: Buffer) => chunks.push(chunk));
                    response.on('end', () =>
                        resolve({
                            statusCode: response.statusCode ?? 0,
                            headers: response.headers,
                            body: Buffer.concat(chunks),
                        }),
                    );
                    response.on('error', reject);
                },
            );
            request.setTimeout(options.timeoutMs ?? this.#timeoutMs, () =>
                request.destroy(new Error(`Docker API ${method} ${path} timed out`)),
            );
            request.on('error', reject);
            request.end(payload);
        });
    }

    /**
     * Sends a request and parses the JSON answer
     *
     * @param method HTTP method
     * @param path path with query
     * @param body JSON body
     * @param options timeout
     */
    async #json<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
        const response = await this.request(method, path, { ...options, body });
        if (response.statusCode < 200 || response.statusCode >= 300) {
            throw DockerApi.errorOf(response, method, path);
        }
        const text = response.body.toString('utf8');
        return (text ? JSON.parse(text) : undefined) as T;
    }

    /**
     * Sends a request that has no answer to parse; 304 (already in that state) counts as success
     *
     * @param method HTTP method
     * @param path path with query
     * @param body JSON body
     */
    async #call(method: string, path: string, body?: unknown): Promise<void> {
        const response = await this.request(method, path, { body });
        if ((response.statusCode < 200 || response.statusCode >= 300) && response.statusCode !== 304) {
            throw DockerApi.errorOf(response, method, path);
        }
    }

    /**
     * Makes an error from an answer of the API
     *
     * @param response the answer
     * @param method HTTP method
     * @param path path
     */
    static errorOf(response: RawResponse, method: string, path: string): DockerApiError {
        let message = response.body.toString('utf8').trim();
        try {
            const parsed = JSON.parse(message) as { message?: string };
            message = parsed.message ?? message;
        } catch {
            // not JSON
        }
        return new DockerApiError(
            `${method} ${path.split('?')[0]}: ${message || `HTTP ${response.statusCode}`}`,
            response.statusCode,
        );
    }

    /** Version of Docker */
    version(): Promise<VersionInfo> {
        return this.#json('GET', '/version');
    }

    /**
     * Lists containers
     *
     * @param all also the ones that do not run
     */
    listContainers(all = false): Promise<ContainerSummary[]> {
        return this.#json('GET', `/containers/json${all ? '?all=1' : ''}`);
    }

    /**
     * Inspects a container; null if there is none
     *
     * @param idOrName ID or name
     */
    async inspectContainer(idOrName: string): Promise<ContainerInspect | null> {
        try {
            return await this.#json<ContainerInspect>('GET', `/containers/${encodeURIComponent(idOrName)}/json`);
        } catch (error) {
            if (error instanceof DockerApiError && error.statusCode === 404) {
                return null;
            }
            throw error;
        }
    }

    /**
     * Inspects an image; null if there is none
     *
     * @param reference image ID or reference
     */
    async inspectImage(reference: string): Promise<ImageInspect | null> {
        try {
            return await this.#json<ImageInspect>('GET', `/images/${reference}/json`);
        } catch (error) {
            if (error instanceof DockerApiError && error.statusCode === 404) {
                return null;
            }
            throw error;
        }
    }

    /**
     * Inspects a network
     *
     * @param idOrName ID or name
     */
    inspectNetwork(idOrName: string): Promise<NetworkInspect> {
        return this.#json('GET', `/networks/${encodeURIComponent(idOrName)}`);
    }

    /**
     * Asks the registry for the digest of a reference, with the credentials of the Docker daemon
     *
     * @param reference e.g. `iobroker/iobroker:latest`
     */
    distribution(reference: string): Promise<DistributionInspect> {
        return this.#json('GET', `/distribution/${reference}/json`);
    }

    /**
     * Pulls an image. Docker answers with one JSON object per line; an error comes as `{"error": ...}` in it
     *
     * @param repository e.g. `iobroker/iobroker`
     * @param tag e.g. `latest`
     * @param timeoutMs inactivity timeout
     */
    async pull(repository: string, tag: string, timeoutMs = 10 * 60_000): Promise<void> {
        const path = `/images/create?fromImage=${encodeURIComponent(repository)}&tag=${encodeURIComponent(tag)}`;
        const response = await this.request('POST', path, { timeoutMs });
        if (response.statusCode !== 200) {
            throw DockerApi.errorOf(response, 'POST', path);
        }
        for (const line of response.body.toString('utf8').split('\n')) {
            if (!line.trim()) {
                continue;
            }
            let message: { error?: string; errorDetail?: { message?: string } };
            try {
                message = JSON.parse(line) as typeof message;
            } catch {
                continue;
            }
            if (message.error) {
                throw new DockerApiError(`Pull of ${repository}:${tag}: ${message.error}`, 500);
            }
        }
    }

    /**
     * Stops a container
     *
     * @param id container ID
     * @param timeoutSeconds seconds before Docker kills it
     */
    async stopContainer(id: string, timeoutSeconds: number): Promise<void> {
        const path = `/containers/${encodeURIComponent(id)}/stop?t=${String(timeoutSeconds)}`;
        const response = await this.request('POST', path, { timeoutMs: (timeoutSeconds + 60) * 1000 });
        if (response.statusCode !== 204 && response.statusCode !== 304) {
            throw DockerApi.errorOf(response, 'POST', path);
        }
    }

    /**
     * Starts a container
     *
     * @param id container ID
     */
    startContainer(id: string): Promise<void> {
        return this.#call('POST', `/containers/${encodeURIComponent(id)}/start`);
    }

    /**
     * Renames a container
     *
     * @param id container ID
     * @param name the new name
     */
    renameContainer(id: string, name: string): Promise<void> {
        return this.#call('POST', `/containers/${encodeURIComponent(id)}/rename?name=${encodeURIComponent(name)}`);
    }

    /**
     * Creates a container
     *
     * @param name its name
     * @param body its configuration
     */
    createContainer(name: string, body: CreateContainerBody): Promise<{ Id: string; Warnings?: string[] | null }> {
        return this.#json('POST', `/containers/create?name=${encodeURIComponent(name)}`, body);
    }

    /**
     * Removes a container. Its volumes are never removed
     *
     * @param id container ID
     */
    removeContainer(id: string): Promise<void> {
        return this.#call('DELETE', `/containers/${encodeURIComponent(id)}?force=1&v=0`);
    }

    /**
     * Removes an image if no container uses it; returns false if Docker refuses. An image that is gone counts as
     * removed: the containerd image store of Docker drops the entry of an image once its tag points to another one
     *
     * @param id image ID
     */
    async removeImage(id: string): Promise<boolean> {
        const response = await this.request('DELETE', `/images/${encodeURIComponent(id)}`);
        return response.statusCode === 200 || response.statusCode === 404;
    }

    /**
     * Connects a container to a network
     *
     * @param network network name or ID
     * @param containerId container ID
     * @param endpoint settings in that network
     */
    connectNetwork(network: string, containerId: string, endpoint: EndpointSettings): Promise<void> {
        return this.#call('POST', `/networks/${encodeURIComponent(network)}/connect`, {
            Container: containerId,
            EndpointConfig: endpoint,
        });
    }

    /**
     * Status of a path in a container; null if it does not exist
     *
     * @param id container ID
     * @param path absolute path in the container
     */
    async statPath(id: string, path: string): Promise<PathStat | null> {
        const url = `/containers/${encodeURIComponent(id)}/archive?path=${encodeURIComponent(path)}`;
        const response = await this.request('HEAD', url);
        if (response.statusCode === 404) {
            return null;
        }
        if (response.statusCode !== 200) {
            throw DockerApi.errorOf(response, 'HEAD', url);
        }
        const header = response.headers['x-docker-container-path-stat'];
        if (typeof header !== 'string') {
            throw new DockerApiError(`HEAD ${url}: no path status in the answer`, 500);
        }
        return JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as PathStat;
    }

    /**
     * Reads a path of a container as tar archive; null if it does not exist
     *
     * @param id container ID
     * @param path absolute path in the container
     */
    async getArchive(id: string, path: string): Promise<Buffer | null> {
        const url = `/containers/${encodeURIComponent(id)}/archive?path=${encodeURIComponent(path)}`;
        const response = await this.request('GET', url);
        if (response.statusCode === 404) {
            return null;
        }
        if (response.statusCode !== 200) {
            throw DockerApi.errorOf(response, 'GET', url);
        }
        return response.body;
    }

    /**
     * Extracts a tar archive into a directory of a container, with the owners that are in the archive
     *
     * @param id container ID
     * @param path absolute path of an existing directory in the container
     * @param archive the tar archive
     */
    async putArchive(id: string, path: string, archive: Buffer): Promise<void> {
        const url = `/containers/${encodeURIComponent(id)}/archive?path=${encodeURIComponent(path)}&copyUIDGID=1`;
        const response = await this.request('PUT', url, { body: archive, contentType: 'application/x-tar' });
        if (response.statusCode !== 200) {
            throw DockerApi.errorOf(response, 'PUT', url);
        }
    }
}
