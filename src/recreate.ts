import { isDeepStrictEqual } from 'node:util';

import type {
    ContainerConfig,
    ContainerInspect,
    CreateContainerBody,
    EndpointSettings,
    HostConfig,
    ImageInspect,
} from './dockerTypes.js';

/** How the new container is created */
export interface CreatePlan {
    /** Name of the container, without `/` */
    name: string;
    /** Body of `POST /containers/create`, with the first network */
    body: CreateContainerBody;
    /** Networks to connect after the create, in this order */
    extraNetworks: { name: string; endpoint: EndpointSettings }[];
}

/** Keys of `Config` that come from the image unless they were given for the container */
const IMAGE_DEFAULT_KEYS = ['Cmd', 'Entrypoint', 'WorkingDir', 'User', 'StopSignal', 'Shell', 'Healthcheck', 'OnBuild'];

/** Network drivers where the MAC address is seen in the LAN, so it is kept */
const LAN_DRIVERS = ['macvlan', 'ipvlan'];

/** Label in which Docker Compose keeps the image ID */
const COMPOSE_IMAGE_LABEL = 'com.docker.compose.image';

function withoutItems(values: string[] | null | undefined, inherited: string[] | null | undefined): string[] {
    const fromImage = new Set(inherited ?? []);
    return (values ?? []).filter(value => !fromImage.has(value));
}

function withoutEntries<T>(
    values: Record<string, T> | null | undefined,
    inherited: Record<string, T> | null | undefined,
    compareValues: boolean,
): Record<string, T> | undefined {
    const result: Record<string, T> = {};
    for (const [key, value] of Object.entries(values ?? {})) {
        const fromImage = inherited && key in inherited && (!compareValues || inherited[key] === value);
        if (!fromImage) {
            result[key] = value;
        }
    }
    return Object.keys(result).length ? result : undefined;
}

/**
 * The target of a bind, `source:target[:options]`
 *
 * @param bind the bind
 */
function bindTarget(bind: string): string {
    return bind.split(':')[1] ?? bind;
}

/**
 * The settings of a network endpoint that are given at create time; what Docker assigned when the container started
 * (address, gateway, endpoint ID) is left out
 *
 * @param endpoint the inspected endpoint
 * @param containerId the ID of the old container: its short form is an alias Docker adds by itself
 * @param driver the network driver
 */
function endpointForCreate(
    endpoint: EndpointSettings,
    containerId: string,
    driver: string | undefined,
): EndpointSettings {
    const result: EndpointSettings = {};
    if (endpoint.IPAMConfig && Object.values(endpoint.IPAMConfig).some(value => value)) {
        result.IPAMConfig = endpoint.IPAMConfig;
    }
    if (endpoint.Links?.length) {
        result.Links = endpoint.Links;
    }
    const aliases = (endpoint.Aliases ?? []).filter(alias => !containerId.startsWith(alias));
    if (aliases.length) {
        result.Aliases = aliases;
    }
    if (endpoint.DriverOpts && Object.keys(endpoint.DriverOpts).length) {
        result.DriverOpts = endpoint.DriverOpts;
    }
    if (driver && LAN_DRIVERS.includes(driver) && endpoint.MacAddress) {
        result.MacAddress = endpoint.MacAddress;
    }
    return result;
}

/**
 * Plans the new container: the configuration of the old one, without what the old image set, so the defaults of the
 * new image apply (e.g. its variables `VERSION` and `BUILD`); with the anonymous volumes of the old one, so no data
 * is left behind; with the same name, host name and networks.
 *
 * @param container the old container
 * @param oldImage the image of the old container
 * @param imageRef the reference to create the new container from, e.g. `iobroker/iobroker:latest`
 * @param newImageId the ID of the new image
 * @param networkDrivers the driver of every network of the container, by name
 */
export function buildCreatePlan(
    container: ContainerInspect,
    oldImage: ImageInspect,
    imageRef: string,
    newImageId: string,
    networkDrivers: Record<string, string>,
): CreatePlan {
    const imageConfig: ContainerConfig = oldImage.Config ?? {};
    const config: ContainerConfig = structuredClone(container.Config);

    config.Image = imageRef;
    config.Env = withoutItems(config.Env, imageConfig.Env);
    const labels = withoutEntries(config.Labels, imageConfig.Labels, true) ?? {};
    if (labels[COMPOSE_IMAGE_LABEL]) {
        labels[COMPOSE_IMAGE_LABEL] = newImageId;
    }
    config.Labels = labels;
    for (const key of IMAGE_DEFAULT_KEYS) {
        if (key in config && (config[key] === null || isDeepStrictEqual(config[key], imageConfig[key]))) {
            delete config[key];
        }
    }
    const exposedPorts = withoutEntries(config.ExposedPorts, imageConfig.ExposedPorts, false);
    const volumes = withoutEntries(config.Volumes, imageConfig.Volumes, false);
    delete config.ExposedPorts;
    delete config.Volumes;
    if (exposedPorts) {
        config.ExposedPorts = exposedPorts;
    }
    if (volumes) {
        config.Volumes = volumes;
    }

    const hostConfig: HostConfig = structuredClone(container.HostConfig);
    const networkMode = hostConfig.NetworkMode ?? 'default';
    const ownNetworkStack = networkMode !== 'host' && networkMode !== 'none' && !networkMode.startsWith('container:');
    if (!ownNetworkStack) {
        // the container uses the network stack of the host or of another container
        delete config.Hostname;
        delete config.Domainname;
        delete config.MacAddress;
        if (networkMode.startsWith('container:')) {
            delete config.ExposedPorts;
        }
    }

    // anonymous volumes (e.g. /opt/iobroker of the image, if no volume was given) go over to the new container
    const targets = new Set([
        ...(hostConfig.Binds ?? []).map(bindTarget),
        ...(hostConfig.Mounts ?? []).map(mount => mount.Target),
    ]);
    const binds = [...(hostConfig.Binds ?? [])];
    for (const mount of container.Mounts ?? []) {
        if (mount.Type === 'volume' && mount.Name && !targets.has(mount.Destination)) {
            binds.push(`${mount.Name}:${mount.Destination}${mount.RW === false ? ':ro' : ''}`);
            targets.add(mount.Destination);
        }
    }
    if (binds.length) {
        hostConfig.Binds = binds;
    }

    const body: CreateContainerBody = { ...config, HostConfig: hostConfig };
    const extraNetworks: CreatePlan['extraNetworks'] = [];
    const networks = Object.entries(container.NetworkSettings?.Networks ?? {});
    if (ownNetworkStack && networks.length) {
        const endpoints = networks.map(([name, endpoint]) => ({
            name,
            endpoint: endpointForCreate(endpoint, container.Id, networkDrivers[name]),
        }));
        const primaryName = networkMode === 'default' ? 'bridge' : networkMode;
        const primaryIndex = Math.max(
            0,
            endpoints.findIndex(item => item.name === primaryName),
        );
        const [primary] = endpoints.splice(primaryIndex, 1);
        body.NetworkingConfig = { EndpointsConfig: { [primary.name]: primary.endpoint } };
        extraNetworks.push(...endpoints);
    }

    return { name: container.Name.replace(/^\//, ''), body, extraNetworks };
}

/**
 * Why a container cannot be updated by creating it again; undefined if it can
 *
 * @param container the container
 */
export function reasonNotRecreatable(container: ContainerInspect): string | undefined {
    if (container.HostConfig.AutoRemove) {
        return 'The container was started with --rm: Docker would remove it when it stops, so it could not be restored';
    }
    const labels = container.Config.Labels ?? {};
    if (labels['com.docker.swarm.service.id']) {
        return 'The container is a task of a Docker Swarm service: update the service instead';
    }
    if (labels['io.kubernetes.pod.name']) {
        return 'The container belongs to a Kubernetes pod';
    }
    return undefined;
}
