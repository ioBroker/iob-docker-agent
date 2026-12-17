import type { DockerApi } from './dockerApi.js';
import type { ContainerInspect, ImageInspect } from './dockerTypes.js';
import { formatImageRef, normalizeRepository, parseImageRef } from './imageRef.js';
import type { ImageInfo, UpdateInfo } from './protocol.js';

/** Label of the OCI image spec with the version */
const VERSION_LABEL = 'org.opencontainers.image.version';

/**
 * The digest of an image in the registry of a repository
 *
 * @param image the image
 * @param repository the repository, e.g. `iobroker/iobroker`
 */
export function digestOf(image: ImageInspect, repository: string): string | undefined {
    const wanted = normalizeRepository(repository);
    for (const repoDigest of image.RepoDigests ?? []) {
        const at = repoDigest.indexOf('@');
        if (at !== -1 && normalizeRepository(repoDigest.slice(0, at)) === wanted) {
            return repoDigest.slice(at + 1);
        }
    }
    return undefined;
}

/**
 * What the agent reports about an image
 *
 * @param image the inspected image
 * @param reference the reference the container was created with
 */
export function describeImage(image: ImageInspect, reference: string): ImageInfo {
    const parsed = parseImageRef(reference);
    const envVersion = (image.Config?.Env ?? []).find(item => item.startsWith('VERSION='))?.slice('VERSION='.length);
    const info: ImageInfo = { ref: reference, id: image.Id };
    const digest = parsed ? digestOf(image, parsed.repository) : undefined;
    const version = image.Config?.Labels?.[VERSION_LABEL] || envVersion;
    if (digest) {
        info.digest = digest;
    }
    if (version) {
        info.version = version;
    }
    if (image.Created) {
        info.created = image.Created;
    }
    return info;
}

/**
 * Asks whether there is another image for the tag of the container: first locally (the tag may already point to a
 * newer image, e.g. after a `docker pull`), then in the registry. The Docker daemon asks the registry, with its own
 * credentials, so a private registry works when `docker pull` works.
 *
 * @param docker the Docker API
 * @param container the container
 */
export async function checkForUpdate(docker: DockerApi, container: ContainerInspect): Promise<UpdateInfo> {
    const checked = Date.now();
    const reference = container.Config.Image ?? '';
    const parsed = parseImageRef(reference);
    if (!parsed) {
        return { checked, available: false, error: `The container was created from an image ID (${reference})` };
    }
    if (parsed.digest) {
        return { checked, available: false, error: `The image is pinned to a digest (${reference})` };
    }
    const tagImage = await docker.inspectImage(formatImageRef(parsed));
    if (tagImage && tagImage.Id !== container.Image) {
        return { checked, available: true, digest: digestOf(tagImage, parsed.repository) };
    }
    const image = tagImage ?? (await docker.inspectImage(container.Image));
    const localDigest = image ? digestOf(image, parsed.repository) : undefined;
    if (!localDigest) {
        return { checked, available: false, error: `The image was not pulled from ${parsed.repository}` };
    }
    try {
        const remote = await docker.distribution(formatImageRef(parsed));
        const digest = remote.Descriptor.digest;
        return { checked, available: digest !== localDigest, digest };
    } catch (error) {
        return { checked, available: false, error: (error as Error).message };
    }
}
