import type {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderStatusSnapshot,
} from "@one-connector/contracts";
import type { ProviderDriver, ProviderInstance } from "./types.ts";

export interface RegisterInstanceInput {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly envOverrides?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly defaultModel?: string;
  readonly config?: unknown;
}

export class ProviderRegistry {
  readonly #drivers = new Map<ProviderDriverKind, ProviderDriver<unknown>>();
  readonly #instances = new Map<ProviderInstanceId, ProviderInstance>();
  readonly #cachedSnapshots = new Map<ProviderInstanceId, ProviderStatusSnapshot>();

  registerDriver<TConfig>(driver: ProviderDriver<TConfig>): void {
    this.#drivers.set(driver.driverKind, driver as unknown as ProviderDriver<unknown>);
  }

  registerInstance(input: RegisterInstanceInput): ProviderInstance {
    const driver = this.#drivers.get(input.driverKind);
    if (!driver) {
      throw new Error(`Unknown provider driver: ${input.driverKind}`);
    }

    const rawConfig = input.config ?? driver.defaultConfig();
    const config = driver.configSchema.parse(rawConfig);

    const instance = driver.create({
      instanceId: input.instanceId,
      envOverrides: input.envOverrides,
      timeoutMs: input.timeoutMs,
      defaultModel: input.defaultModel,
      config,
    });

    this.#instances.set(input.instanceId, instance);
    return instance;
  }

  getInstance(instanceId: ProviderInstanceId): ProviderInstance | undefined {
    return this.#instances.get(instanceId);
  }

  listInstances(): ProviderInstance[] {
    return [...this.#instances.values()];
  }

  async refreshPassiveSnapshots(): Promise<ProviderStatusSnapshot[]> {
    const snapshots = await Promise.all(
      this.listInstances().map(async (instance) => {
        const snapshot = await instance.passiveCheck();
        this.#cachedSnapshots.set(instance.instanceId, snapshot);
        return snapshot;
      }),
    );
    return snapshots;
  }

  getCachedSnapshots(): ProviderStatusSnapshot[] {
    return [...this.#cachedSnapshots.values()];
  }

  setCachedSnapshot(snapshot: ProviderStatusSnapshot): void {
    this.#cachedSnapshots.set(snapshot.instanceId, snapshot);
  }
}
