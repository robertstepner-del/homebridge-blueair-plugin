import {
  API,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
  Characteristic,
} from "homebridge";

import { PLATFORM_NAME, PLUGIN_NAME, Config, defaultConfig } from "./utils";
import { defaultsDeep } from "lodash";
import BlueAirAwsApi, {
  BlueAirDeviceStatus,
  DEVICE_TYPES,
} from "./api/BlueAirAwsApi";
import { LoginRejectedError } from "./api/GigyaApi";
import { BlueAirDevice, BlueAirAccessory } from "./accessory";
import EventEmitter from "events";

const FIRST_RETRY_DELAY = 10 * 1000;
const MAX_RETRY_DELAY = 10 * 60 * 1000;

export class BlueAirPlatform
  extends EventEmitter
  implements DynamicPlatformPlugin
{
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  // this is used to track restored cached accessories
  public readonly accessories: PlatformAccessory[] = [];

  private readonly platformConfig: Config;
  private readonly blueAirApi: BlueAirAwsApi;

  private existingUuids: string[] = [];

  private devices: BlueAirDevice[] = [];
  private polling: NodeJS.Timeout | null = null;
  private failures = 0;

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    super();
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.platformConfig = defaultsDeep(config, defaultConfig);
    this.log.debug("Finished initializing platform:", this.platformConfig.name);

    if (
      !this.platformConfig.username ||
      !this.platformConfig.password ||
      !this.platformConfig.accountUuid
    ) {
      this.log.error(
        "Missing required configuration options! Please do the device discovery in the configuration UI and/or check your\
      config.json file",
      );
    }

    this.blueAirApi = new BlueAirAwsApi(
      this.platformConfig.username,
      this.platformConfig.password,
      this.platformConfig.region,
      log,
      this.platformConfig.cloudRegion || this.platformConfig.region,
      {
        ids: this.platformConfig.devices
          .filter((device) => this.isHumidifierDevice(device))
          .map(({ id }) => id),
        onSample: (id, sample) =>
          this.devices
            .find((d) => d.id === id)
            ?.updateHumidity(sample.value, sample.at),
      },
    );
    this.api.on("shutdown", () => {
      this.blueAirApi.close();
      for (const device of this.devices) {
        device.clearLiveHumidity();
      }
    });

    this.api.on("didFinishLaunching", () => {
      // Skip API initialization if credentials are missing (first-time setup)
      if (
        !this.platformConfig.username ||
        !this.platformConfig.password ||
        !this.platformConfig.accountUuid
      ) {
        this.log.warn(
          "Skipping device initialization — credentials not configured yet. " +
            "Please use the Homebridge UI to discover and configure your devices.",
        );
        return;
      }

      this.getInitialDeviceStates();
    });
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
    try {
      const devices = await this.blueAirApi.getDeviceStatus(
        this.platformConfig.accountUuid,
        this.existingUuids,
      );
      for (const known of this.devices) {
        if (!devices.some(({ id }) => known.id === id)) {
          known.clearLiveHumidity();
        }
      }
      for (const device of devices) {
        const blueAirDevice = this.devices.find((d) => d.id === device.id);
        if (!blueAirDevice) {
          this.log.error(`[${device.name}] Device not found in cache!`);
          continue;
        }
        this.log.debug(`[${device.name}] Updating device state...`);
        blueAirDevice.emit("update", device);
      }
      this.log.debug("Devices states updated!");
      this.failures = 0;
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
      let uuids = this.platformConfig.devices.map((device) => device.id);
      const devices = await this.blueAirApi.getDeviceStatus(
        this.platformConfig.accountUuid,
        uuids,
      );

      // Log status at startup for visibility
      this.log.info(`Found ${devices.length} device(s) in API response`);
      for (const device of devices) {
        const config = this.platformConfig.devices.find(
          (c) => c.id === device.id,
        );
        const deviceType =
          config && this.isHumidifierDevice(config)
            ? "Humidifier"
            : "Air Purifier";
        this.log.info(
          `[${device.name}] Type: ${deviceType}, Model: ${config?.model || "Unknown"}`,
        );
      }

      for (const device of devices) {
        this.addDevice(device);
        uuids = uuids.filter((uuid) => uuid !== device.id);
      }

      for (const uuid of uuids) {
        const device = this.platformConfig.devices.find(
          (device) => device.id === uuid,
        )!;
        this.log.warn(`[${device.name}] Device not found in AWS API response!`);
      }

      this.log.info("All configured devices have been added!");
      this.failures = 0;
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

  async addDevice(device: BlueAirDeviceStatus) {
    const uuid = this.api.hap.uuid.generate(device.id);
    const existingAccessory = this.accessories.find(
      (accessory) => accessory.UUID === uuid,
    );
    const deviceConfig = this.platformConfig.devices.find(
      (config) => config.id === device.id,
    );
    this.existingUuids.push(device.id);

    if (!deviceConfig) {
      this.log.error(`[${device.name}] Device configuration not found!`);
      return;
    }

    const blueAirDevice = new BlueAirDevice(device);
    this.devices.push(blueAirDevice);

    blueAirDevice.on("setState", async ({ id, name, attribute, value }) => {
      this.log.info(`[${name}] API → Setting ${attribute} = ${value}`);

      // Clear polling to avoid conflicts
      this.polling && clearTimeout(this.polling);
      let success = false;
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
        blueAirDevice.emit("setStateDone", success);
        this.schedule(
          this.getValidDevicesStatus,
          this.platformConfig.pollingInterval * 1000,
        );
      }
    });

    // Determine if this is a humidifier based on model name or device config
    const isHumidifier = this.isHumidifierDevice(deviceConfig);

    if (existingAccessory) {
      this.log.info(
        `[${deviceConfig.name}] Restoring existing accessory from cache: ${existingAccessory.displayName}`,
      );
      new BlueAirAccessory(
        this,
        existingAccessory,
        blueAirDevice,
        deviceConfig,
        isHumidifier ? "humidifier" : "air-purifier",
      );
    } else {
      this.log.info("Adding new accessory:", device.name);
      const accessory = new this.api.platformAccessory(device.name, uuid);
      new BlueAirAccessory(
        this,
        accessory,
        blueAirDevice,
        deviceConfig,
        isHumidifier ? "humidifier" : "air-purifier",
      );
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
        accessory,
      ]);
    }
  }

  /**
   * Get available devices from API for auto-discovery
   * Used by the configuration UI to populate available devices
   */
  async getAvailableDevices(): Promise<
    Array<{ uuid: string; name: string; type: string; mac: string }>
  > {
    try {
      await this.blueAirApi.login();
      const devices = await this.blueAirApi.getDevices();
      return devices.map((d) => ({
        uuid: d.uuid,
        name: d.name,
        type: d.type,
        mac: d.mac,
      }));
    } catch (error) {
      this.log.error("Error getting available devices:", error);
      return [];
    }
  }

  private isHumidifierDevice(deviceConfig: {
    model?: string;
    name?: string;
    type?: string;
    targetHumidityAttribute?: string;
  }): boolean {
    const deviceName = (
      deviceConfig.model ||
      deviceConfig.name ||
      ""
    ).toLowerCase();
    const deviceType = (deviceConfig.type || "").toLowerCase();

    // Check device type first (from API)
    if (
      deviceConfig.targetHumidityAttribute ||
      deviceType.includes(DEVICE_TYPES.HUMIDIFIER) ||
      deviceType.includes("humidity")
    ) {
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
