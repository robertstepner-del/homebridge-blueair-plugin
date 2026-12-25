import {
  API,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
  Characteristic,
} from "homebridge";

import {
  PLATFORM_NAME,
  PLUGIN_NAME,
  Config,
  DeviceConfig,
  Region,
  defaultConfig,
  defaultDeviceConfig,
  detectCapabilities,
} from "./utils";
import { defaultsDeep } from "lodash";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import BlueAirAwsApi, {
  BlueAirDeviceState,
  BlueAirDeviceStatus,
} from "./api/BlueAirAwsApi";
import { LoginRejectedError } from "./api/GigyaApi";
import { BlueAirDevice, BlueAirAccessory } from "./accessory";
import { getModeControls } from "./modes";
import { getTileDevice, prepareTiles } from "./tiles";

const FIRST_RETRY_DELAY = 10 * 1000;
const MAX_RETRY_DELAY = 10 * 60 * 1000;
// Shortest wait between a change sent to a device and the next status request
const WRITE_SETTLE_DELAY = 10 * 1000;

// The config entries of this plugin. A config.json can hold several, for
// example one under each of the plugin's two platform names.
const entries = new WeakMap<API, BlueAirPlatform[]>();

export class BlueAirPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  // this is used to track restored cached accessories
  public readonly accessories: PlatformAccessory[] = [];

  private readonly platformConfig: Config;
  private readonly blueAirApi!: BlueAirAwsApi;
  /** The name of this config entry, without the optional plugin name. */
  private readonly platformName: string;
  /** Has an account and a known region. */
  private readonly isUsable: boolean;

  private devices: BlueAirDevice[] = [];
  // Configured devices that the last status reply left out
  private missingDevices = new Set<string>();
  // Devices whose accessory could not be built, so they are not tried again
  private failedDevices = new Set<string>();
  private polling: NodeJS.Timeout | null = null;
  private lastPoll = 0;
  private failures = 0;
  // True while the next status request is a retry after an error
  private retrying = false;
  private overduePoll = 0;
  // Counts the starts and ends of changes sent to devices
  private writes = 0;

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.platformName = config.platform?.split(".").pop() ?? PLATFORM_NAME;
    this.platformConfig = defaultsDeep(config, defaultConfig);
    this.platformConfig.devices = this.getValidDevices();
    this.platformConfig.pollingInterval = this.getValidPollingInterval();
    this.log.debug("Finished initializing platform:", this.platformConfig.name);

    const hasCredentials =
      !!this.platformConfig.username &&
      !!this.platformConfig.password &&
      !!this.platformConfig.accountUuid;
    if (!hasCredentials) {
      this.log.error(
        "Missing required configuration options! Please do the device discovery in the settings screen or check your config.json file",
      );
    }

    const unknownRegion = this.findUnknownRegion();
    if (unknownRegion !== undefined) {
      this.log.error(
        `Unknown region "${unknownRegion}" in the plugin settings. Use one of: ${Object.values(Region).join(", ")}.`,
      );
    } else {
      this.blueAirApi = new BlueAirAwsApi(
        this.platformConfig.username,
        this.platformConfig.password,
        this.platformConfig.region,
        log,
        this.platformConfig.cloudRegion || this.platformConfig.region,
        {
          isNeeded: this.needsHumidityFeed.bind(this),
          onSample: (id, { value, at }) =>
            this.devices.find((d) => d.id === id)?.updateHumidity(value, at),
        },
      );
    }

    this.isUsable = hasCredentials && unknownRegion === undefined;
    entries.set(api, [...(entries.get(api) ?? []), this]);

    this.api.on("shutdown", () => {
      this.blueAirApi?.close();
      for (const device of this.devices) {
        device.clearLiveHumidity();
      }
    });

    this.api.on("didFinishLaunching", () => {
      this.claimDevices();
      if (this.platformConfig.devices.length > 0) {
        this.pointSettingsScreenHere();
      }

      // Skip API initialization if credentials are missing (first-time setup)
      if (!hasCredentials) {
        this.log.warn(
          "Skipping device initialization — credentials not configured yet. " +
            "Please use the Homebridge UI to discover and configure your devices.",
        );
        return;
      }
      if (unknownRegion !== undefined) {
        return;
      }
      if (this.platformConfig.devices.length === 0) {
        this.log.warn(
          "No devices configured. Please use the Homebridge UI to discover and add your devices.",
        );
        return;
      }

      this.removeUnconfiguredAccessories();
      this.getInitialDeviceStates();
    });
  }

  /** Configured devices with an id, each id once, with the defaults filled in. */
  private getValidDevices(): DeviceConfig[] {
    const configured: unknown = this.platformConfig.devices;
    const devices: DeviceConfig[] = [];
    for (const device of Array.isArray(configured) ? configured : []) {
      if (typeof device?.id !== "string" || !device.id) {
        continue;
      }
      if (devices.some((added) => added.id === device.id)) {
        this.log.warn(
          `[${device.name}] Device ${device.id} is in the configuration more than once. Using the first entry.`,
        );
        continue;
      }
      devices.push(defaultsDeep(device, defaultDeviceConfig));
    }
    return devices;
  }

  private getValidPollingInterval(): number {
    const configured: unknown = this.platformConfig.pollingInterval;
    const interval = Number(configured);
    if (!(interval > 0)) {
      this.log.warn(
        `Polling interval "${configured}" is not a number of seconds. Using ${defaultConfig.pollingInterval} seconds.`,
      );
      return defaultConfig.pollingInterval;
    }
    return interval;
  }

  private findUnknownRegion(): string | undefined {
    const regions = Object.values(Region) as string[];
    const { region, cloudRegion } = this.platformConfig;
    if (!regions.includes(region)) {
      return String(region);
    }
    if (cloudRegion && !regions.includes(cloudRegion)) {
      return String(cloudRegion);
    }
    return undefined;
  }

  private get entries(): BlueAirPlatform[] {
    return entries.get(this.api)!;
  }

  private hasDevice(uuid: string): boolean {
    return this.platformConfig.devices.some(
      ({ id }) => this.api.hap.uuid.generate(id) === uuid,
    );
  }

  /** Leave out the devices that another config entry of this plugin has. */
  private claimDevices() {
    this.platformConfig.devices = this.platformConfig.devices.filter(
      ({ id, name }) => {
        const uuid = this.api.hap.uuid.generate(id);
        const usable = this.entries.filter(
          (entry) => entry.isUsable && entry.hasDevice(uuid),
        );
        const owner =
          usable.find(({ accessories }) =>
            accessories.some(({ UUID }) => UUID === uuid),
          ) ??
          usable[0] ??
          this;
        if (owner !== this) {
          this.log.warn(
            `[${name}] Already set up by the "${owner.platformName}" entry in config.json. ` +
              `It can be removed from the "${this.platformName}" entry.`,
          );
        }
        return owner === this;
      },
    );
  }

  /**
   * The settings screen edits the config entry with the platform name in the
   * schema. For an entry with the former name, give it a schema with that name.
   */
  private pointSettingsScreenHere() {
    const custom = join(
      this.api.user.storagePath(),
      `.${PLUGIN_NAME}-v1.schema.json`,
    );
    try {
      if (this.platformName !== PLATFORM_NAME) {
        const schema = JSON.parse(
          readFileSync(join(__dirname, "../config.schema.json"), "utf8"),
        );
        schema.pluginAlias = this.platformName;
        writeFileSync(custom, JSON.stringify(schema));
      } else {
        rmSync(custom, { force: true });
      }
    } catch (error) {
      this.log.warn(`Could not update the settings screen: ${error}`);
    }
  }

  private removeUnconfiguredAccessories() {
    this.removeAccessories((accessory) => {
      const tileDevice = getTileDevice(accessory);
      const uuid = tileDevice
        ? this.api.hap.uuid.generate(tileDevice)
        : accessory.UUID;
      return !this.entries.some((entry) => entry.hasDevice(uuid));
    });
  }

  private removeAccessories(isUnused: (a: PlatformAccessory) => boolean) {
    const removed = this.accessories.filter(isUnused);
    if (removed.length === 0) {
      return;
    }
    for (const accessory of removed) {
      this.log.info(
        `Removing accessory that is no longer configured: ${accessory.displayName}`,
      );
      this.accessories.splice(this.accessories.indexOf(accessory), 1);
    }
    this.api.unregisterPlatformAccessories(
      PLUGIN_NAME,
      this.platformName,
      removed,
    );
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.log.info("Loading accessory from cache:", accessory.displayName);
    this.accessories.push(accessory);
  }

  /** Run the task after the delay, instead of any task already waiting. */
  private schedule(task: () => Promise<void>, delay: number) {
    this.polling && clearTimeout(this.polling);
    this.polling = setTimeout(task.bind(this), delay);
  }

  private retryLater(message: string, error: Error, task: () => Promise<void>) {
    const delay = this.getRetryDelay(error);
    this.retrying = true;
    this.log.warn(
      `${message}: ${error.message}. Retrying in ${Math.round(delay / 1000)} seconds...`,
    );
    if (error instanceof LoginRejectedError) {
      this.log.error(
        `${error.advice}, then restart Homebridge. ` +
          "Waiting before the next login, because repeated failed logins lock the account.",
      );
    }
    this.log.debug("Error stack:", error.stack);
    this.schedule(task, delay);
  }

  private getRetryDelay(error: Error): number {
    const interval = this.platformConfig.pollingInterval * 1000;
    if (error instanceof LoginRejectedError) {
      return Math.max(error.retryAt - Date.now(), interval);
    }

    this.failures++;
    if (
      error.message.includes("rate limit") ||
      error.message.includes("too many calls")
    ) {
      return Math.max(
        Math.min(interval * 2 ** this.failures, MAX_RETRY_DELAY),
        interval,
      );
    }
    return Math.min(
      FIRST_RETRY_DELAY * 2 ** (this.failures - 1),
      MAX_RETRY_DELAY,
    );
  }

  async getValidDevicesStatus() {
    this.log.debug("Updating devices states...");
    const { writes } = this;
    try {
      const devices = await this.blueAirApi.getDeviceStatus(
        this.platformConfig.accountUuid,
        this.platformConfig.devices.map((device) => device.id),
      );
      this.failures = 0;
      this.retrying = false;
      if (writes !== this.writes) {
        // The reply can be older than a change made while it was on its way
        this.schedule(this.getValidDevicesStatus, this.getDelayAfterWrite());
        return;
      }
      this.applyDeviceStatus(devices);
      this.log.debug("Devices states updated!");
      this.lastPoll = Date.now();
    } catch (error) {
      this.retryLater(
        "Error getting valid devices status",
        error as Error,
        this.getValidDevicesStatus,
      );
      return;
    }

    // Schedule next update with normal interval
    this.schedule(
      this.getValidDevicesStatus,
      this.platformConfig.pollingInterval * 1000,
    );
  }

  async getInitialDeviceStates() {
    this.log.info("Getting initial device states...");
    try {
      const devices = await this.blueAirApi.getDeviceStatus(
        this.platformConfig.accountUuid,
        this.platformConfig.devices.map((device) => device.id),
      );

      this.log.info(`Found ${devices.length} device(s) in API response`);
      this.applyDeviceStatus(devices);

      const configured = this.platformConfig.devices.length;
      if (this.devices.length === configured) {
        this.log.info("All configured devices have been added!");
      } else {
        this.log.info(
          `${this.devices.length} of ${configured} configured devices have been added. ` +
            "The others are added when Blueair reports them.",
        );
      }
      this.failures = 0;
      this.retrying = false;
      this.lastPoll = Date.now();
      // Add a small delay before starting polling to reduce API pressure
      this.schedule(this.getValidDevicesStatus, 5000);
    } catch (error) {
      this.retryLater(
        "Error getting initial device states",
        error as Error,
        this.getInitialDeviceStates,
      );
    }
  }

  /**
   * Pass each status on to its device. A configured device that shows up for
   * the first time gets its accessory here.
   */
  private applyDeviceStatus(statuses: BlueAirDeviceStatus[]) {
    const reported = new Set<string>();
    for (const status of statuses) {
      const deviceConfig = this.platformConfig.devices.find(
        (config) => config.id === status.id,
      );
      if (!deviceConfig || reported.has(status.id)) {
        continue;
      }
      const name = status.name || deviceConfig.name || status.id;

      const blueAirDevice = this.devices.find((d) => d.id === status.id);
      if (blueAirDevice) {
        reported.add(status.id);
        this.log.debug(`[${name}] Updating device state...`);
        blueAirDevice.updateState(status).catch((error) => {
          this.log.error(`[${name}] Failed to update device state:`, error);
        });
      } else if (Object.keys(status.state).length > 0) {
        // Without its states the kind of device is not known yet
        reported.add(status.id);
        this.addDevice({ ...status, name }, deviceConfig);
      }
    }

    for (const { id, name } of this.platformConfig.devices) {
      if (reported.has(id)) {
        if (this.missingDevices.delete(id)) {
          this.log.info(`[${name}] Device is back in the AWS API response.`);
        }
      } else if (!this.missingDevices.has(id)) {
        this.missingDevices.add(id);
        this.log.warn(`[${name}] Device not found in AWS API response!`);
        this.devices.find((d) => d.id === id)?.clearLiveHumidity();
      }
    }
  }

  private addDevice(device: BlueAirDeviceStatus, deviceConfig: DeviceConfig) {
    if (this.failedDevices.has(device.id)) {
      return;
    }
    try {
      this.createAccessory(device, deviceConfig);
    } catch (error) {
      this.failedDevices.add(device.id);
      this.log.error(`[${device.name}] Failed to add the device:`, error);
    }
  }

  private createAccessory(
    device: BlueAirDeviceStatus,
    deviceConfig: DeviceConfig,
  ) {
    const uuid = this.api.hap.uuid.generate(device.id);
    // Homebridge can give it to another entry than the one that has the device
    const cached = this.entries.flatMap(({ accessories }) => accessories);
    const existingAccessory = cached.find(({ UUID }) => UUID === uuid);

    // Combo devices are purifiers with an added humidifier.
    const isCombo = getModeControls(device.state).humidifier !== undefined;
    const isHumidifier =
      !isCombo && this.isHumidifierDevice(deviceConfig, device.state);
    const deviceType = isCombo
      ? "Air Purifier and Humidifier"
      : isHumidifier
        ? "Humidifier"
        : "Air Purifier";
    this.log.info(
      `[${device.name}] Type: ${deviceType}, Model: ${deviceConfig.model || "Unknown"}`,
    );

    const blueAirDevice = new BlueAirDevice(device);

    blueAirDevice.on("setState", async ({ id, name, attribute, value }) => {
      this.log.info(`[${name}] API → Setting ${attribute} = ${value}`);

      // Hold the next status request back, so that it does not read the old
      // value. A retry after an error keeps its own timing.
      if (!this.retrying && this.polling) {
        clearTimeout(this.polling);
      }
      let success = false;
      this.writes++;
      try {
        await this.blueAirApi.setDeviceStatus(id, attribute, value);
        this.log.info(
          `[${name}] API ✓ Successfully set ${attribute} = ${value}`,
        );
        success = true;
      } catch (error) {
        this.log.error(
          `[${name}] API ✗ Failed to set ${attribute} = ${value}`,
          error,
        );
      } finally {
        this.writes++;
        blueAirDevice.emit("setStateDone", success);
        if (!this.retrying) {
          this.schedule(this.getValidDevicesStatus, this.getDelayAfterWrite());
        }
      }
    });

    const { tiles, created } =
      isCombo || isHumidifier
        ? prepareTiles(
            this.api,
            cached,
            blueAirDevice,
            deviceConfig,
            isCombo ? "combo" : "humidifier",
          )
        : { tiles: {}, created: [] };
    const kept = Object.values(tiles);
    for (const entry of this.entries) {
      entry.removeAccessories(
        (a) => getTileDevice(a) === device.id && !kept.includes(a),
      );
    }

    const accessory =
      existingAccessory ?? new this.api.platformAccessory(device.name, uuid);
    new BlueAirAccessory(
      this,
      accessory,
      blueAirDevice,
      deviceConfig,
      isHumidifier ? "humidifier" : "air-purifier",
      tiles,
    );
    if (existingAccessory) {
      this.log.info(`[${device.name}] Restored accessory from cache`);
    } else {
      this.log.info("Adding new accessory:", device.name);
      this.api.registerPlatformAccessories(PLUGIN_NAME, this.platformName, [
        accessory,
      ]);
    }
    if (created.length > 0) {
      this.api.registerPlatformAccessories(
        PLUGIN_NAME,
        this.platformName,
        created,
      );
    }
    this.devices.push(blueAirDevice);
  }

  /**
   * A full polling interval after a change, but never more than two intervals
   * after the last status, so that frequent changes cannot stop the updates.
   */
  private getDelayAfterWrite(): number {
    const now = Date.now();
    const interval = this.platformConfig.pollingInterval * 1000;
    const shortest = Math.min(interval, WRITE_SETTLE_DELAY);
    const delay = Math.min(interval, this.lastPoll + 2 * interval - now);
    if (delay >= shortest) {
      return delay;
    }
    // The status is overdue. Wait a short time once, which further changes
    // do not start again.
    if (this.overduePoll < now) {
      this.overduePoll = now + shortest;
    }
    return this.overduePoll - now;
  }

  private needsHumidityFeed(id: string, state: BlueAirDeviceState): boolean {
    const deviceConfig = this.platformConfig.devices.find((d) => d.id === id);
    return (
      detectCapabilities(state, {}).hasHumidityTarget ||
      (deviceConfig !== undefined &&
        this.isHumidifierDevice(deviceConfig, state))
    );
  }

  private isHumidifierDevice(
    deviceConfig: DeviceConfig,
    state: BlueAirDeviceState,
  ): boolean {
    // The device itself is the best source: only humidifiers report these
    if (["wlevel", "autorh", "wickusage"].some((key) => key in state)) {
      return true;
    }

    const deviceName = (
      deviceConfig.model ||
      deviceConfig.name ||
      ""
    ).toLowerCase();
    if (deviceConfig.targetHumidityAttribute) {
      return true;
    }

    // Check model name for humidifier patterns
    const humidifierPatterns = [
      "humidifier",
      "humidify",
      "dreamwell",
      "moisture",
      "hygrostat",
    ];
    return humidifierPatterns.some((pattern) => deviceName.includes(pattern));
  }
}
