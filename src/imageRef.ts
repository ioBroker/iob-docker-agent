/** A parsed image reference */
export interface ImageRef {
    /** The repository with registry, e.g. `iobroker/iobroker` or `ghcr.io/buanet/iobroker` */
    repository: string;
    /** The tag, `latest` if none was given */
    tag: string;
    /** The digest after `@`, if the reference is pinned to one */
    digest?: string;
}

/** What a reference may contain; it ends up in URL paths of the Docker API */
const REFERENCE_PATTERN = /^[a-z0-9][a-z0-9._/-]*(?::[\w][\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

/** An image ID, full or short, with or without `sha256:` */
const IMAGE_ID_PATTERN = /^(?:sha256:)?[a-f0-9]{12,64}$/;

/**
 * Parses an image reference as `docker run` takes it. Returns null for an image ID or something that is not a reference
 *
 * @param reference e.g. `iobroker/iobroker`, `iobroker/iobroker:v10` or `localhost:5000/test@sha256:...`
 */
export function parseImageRef(reference: string): ImageRef | null {
    if (IMAGE_ID_PATTERN.test(reference)) {
        return null;
    }
    // a registry with a port, e.g. localhost:5000/name: the colon of the port is not the one of the tag
    const slash = reference.indexOf('/');
    const registryPort = slash !== -1 && reference.slice(0, slash).includes(':') ? reference.slice(0, slash) : '';
    if (registryPort && !/^[a-z0-9][a-z0-9.-]*:\d{1,5}$/.test(registryPort)) {
        return null;
    }
    const rest = registryPort ? reference.slice(slash) : reference;
    if (!REFERENCE_PATTERN.test(registryPort ? `x${rest}` : rest)) {
        return null;
    }

    let remainder = reference;
    let digest: string | undefined;
    const at = remainder.indexOf('@');
    if (at !== -1) {
        digest = remainder.slice(at + 1);
        remainder = remainder.slice(0, at);
    }
    let tag = 'latest';
    const lastSlash = remainder.lastIndexOf('/');
    const lastColon = remainder.lastIndexOf(':');
    if (lastColon > lastSlash) {
        tag = remainder.slice(lastColon + 1);
        remainder = remainder.slice(0, lastColon);
    }
    return { repository: remainder, tag, digest };
}

/**
 * The reference with its tag, without a digest, e.g. `iobroker/iobroker:latest`
 *
 * @param ref the parsed reference
 */
export function formatImageRef(ref: ImageRef): string {
    return `${ref.repository}:${ref.tag}`;
}

/**
 * The repository as Docker Hub knows it, to compare two of them: without `docker.io/` and `library/`
 *
 * @param repository e.g. `docker.io/iobroker/iobroker`
 */
export function normalizeRepository(repository: string): string {
    return repository
        .toLowerCase()
        .replace(/^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, '')
        .replace(/^library\//, '');
}
