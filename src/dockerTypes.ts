/**
 * The parts of the Docker Engine API objects that the agent uses. Docker returns more; what the agent does not know
 * it passes on unchanged when it creates the new container.
 */

/** `Config` of a container or an image */
export interface ContainerConfig {
    /** Host name inside the container */
    Hostname?: string;
    /** Domain name inside the container */
    Domainname?: string;
    /** User the command runs as */
    User?: string;
    /** Environment, `NAME=value` */
    Env?: string[] | null;
    /** Command */
    Cmd?: string[] | null;
    /** Entry point */
    Entrypoint?: string[] | null;
    /** The image reference the container was created with */
    Image?: string;
    /** Labels */
    Labels?: Record<string, string> | null;
    /** Volumes declared by the image */
    Volumes?: Record<string, object> | null;
    /** Working directory */
    WorkingDir?: string;
    /** Exposed ports, e.g. `8081/tcp` */
    ExposedPorts?: Record<string, object> | null;
    /** Health check */
    Healthcheck?: unknown;
    /** Signal to stop the container */
    StopSignal?: string;
    /** Seconds to wait before the container is killed */
    StopTimeout?: number;
    /** MAC address (API < 1.44) */
    MacAddress?: string;
    /** Shell of RUN instructions */
    Shell?: string[] | null;
    /** ONBUILD instructions */
    OnBuild?: string[] | null;
    /** Everything else */
    [key: string]: unknown;
}

/** One bind or volume given with `--mount` */
export interface HostConfigMount {
    /** Path in the container */
    Target: string;
    /** Everything else */
    [key: string]: unknown;
}

/** `HostConfig` of a container */
export interface HostConfig {
    /** `default`, `bridge`, `host`, `none`, `container:<id>` or a network name */
    NetworkMode?: string;
    /** `source:target[:options]` */
    Binds?: string[] | null;
    /** Mounts given with `--mount` */
    Mounts?: HostConfigMount[] | null;
    /** The container is removed when it stops (`--rm`) */
    AutoRemove?: boolean;
    /** Everything else */
    [key: string]: unknown;
}

/** One entry of `Mounts` of an inspected container */
export interface MountPoint {
    /** `bind`, `volume`, `tmpfs`, ... */
    Type: string;
    /** Name of a volume */
    Name?: string;
    /** Path on the host */
    Source?: string;
    /** Path in the container */
    Destination: string;
    /** Writable */
    RW?: boolean;
}

/** The settings of a container in one network */
export interface EndpointSettings {
    /** Static addresses */
    IPAMConfig?: Record<string, unknown> | null;
    /** Legacy links */
    Links?: string[] | null;
    /** Aliases in the network */
    Aliases?: string[] | null;
    /** MAC address in this network */
    MacAddress?: string;
    /** Options of the network driver */
    DriverOpts?: Record<string, string> | null;
    /** ID of the network */
    NetworkID?: string;
    /** Everything else */
    [key: string]: unknown;
}

/** An inspected container (`GET /containers/{id}/json`) */
export interface ContainerInspect {
    /** Container ID */
    Id: string;
    /** Name with a leading `/` */
    Name: string;
    /** Image ID */
    Image: string;
    /** When it was created */
    Created?: string;
    /** Restarts since the last start */
    RestartCount?: number;
    /** State */
    State: {
        /** `created`, `running`, `restarting`, `exited`, ... */
        Status: string;
        /** Running */
        Running: boolean;
        /** Restarting */
        Restarting?: boolean;
        /** Exit code of the last run */
        ExitCode?: number;
        /** Health, if the image has a health check */
        Health?: { Status: string } | null;
    };
    /** Configuration */
    Config: ContainerConfig;
    /** Host configuration */
    HostConfig: HostConfig;
    /** Volumes and binds */
    Mounts?: MountPoint[] | null;
    /** Networks */
    NetworkSettings?: {
        /** Networks by name */
        Networks?: Record<string, EndpointSettings> | null;
    } | null;
}

/** A container in the list (`GET /containers/json`) */
export interface ContainerSummary {
    /** Container ID */
    Id: string;
    /** Names with a leading `/` */
    Names: string[];
    /** The image reference */
    Image: string;
    /** Image ID */
    ImageID: string;
    /** `running`, `exited`, ... */
    State: string;
    /** Labels */
    Labels?: Record<string, string> | null;
}

/** An inspected image (`GET /images/{name}/json`) */
export interface ImageInspect {
    /** Image ID */
    Id: string;
    /** Tags */
    RepoTags?: string[] | null;
    /** `repository@sha256:...` for every registry it was pulled from */
    RepoDigests?: string[] | null;
    /** When it was built */
    Created?: string;
    /** Configuration */
    Config?: ContainerConfig | null;
}

/** An inspected network (`GET /networks/{id}`) */
export interface NetworkInspect {
    /** Network ID */
    Id: string;
    /** Name */
    Name: string;
    /** Driver, e.g. `bridge`, `macvlan` */
    Driver: string;
}

/** The body of `POST /containers/create` */
export interface CreateContainerBody extends ContainerConfig {
    /** Host configuration */
    HostConfig: HostConfig;
    /** The first network, the others are connected after the create (API < 1.44 takes only one) */
    NetworkingConfig?: {
        /** Networks by name */
        EndpointsConfig: Record<string, EndpointSettings>;
    };
}
