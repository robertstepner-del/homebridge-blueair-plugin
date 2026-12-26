// Combined utils from platformUtils.ts and settings.ts

import {
  BlueAirDeviceState,
  BlueAirDeviceSensorData,
} from "./api/BlueAirAwsApi";

export type Config = {
  name: string;
  username: string;
  password: string;
  region: Region;
  // Region of the servers that hold the devices, if it differs from the login region
  cloudRegion?: Region;
  accountUuid: string;
  verboseLogging: boolean;
  uiDebug: boolean;
  pollingInterval: number;
  devices: DeviceConfig[];
};

/**
 * Device capabilities detected dynamically from state keys
 */
export type DeviceCapabilities = {
  hasBrightness: boolean;
  hasNightLight: boolean;
  hasNightMode: boolean;
  hasAutoMode: boolean;
  hasHumidity: boolean;
  hasHumidityTarget: boolean;
  hasWaterLevel: boolean;
  hasTemperature: boolean;
  hasAirQuality: boolean;
  hasGermShield: boolean;
  hasFilterUsage: boolean;
  hasChildLock: boolean;
  hasFanSpeed: boolean;
};

/**
 * Detect device capabilities from available state keys and sensor data
 */
export function detectCapabilities(
  state: Partial<BlueAirDeviceState>,
  sensors: Partial<BlueAirDeviceSensorData>,
): DeviceCapabilities {
  return {
    hasBrightness: "brightness" in state,
    hasNightLight: "nlbrightness" in state || "nlstepless" in state,
    hasNightMode: "nightmode" in state,
    hasAutoMode: "automode" in state,
    hasWaterLevel: "wlevel" in state,
    hasGermShield: "germshield" in state,
    hasFilterUsage: "filterusage" in state,
    hasChildLock: "childlock" in state,
    hasFanSpeed: "fanspeed" in state,
    hasHumidityTarget:
      "autorh" in state ||
      Object.keys(state).some((k) =>
        /target.*hum|hum.*target|humidity.*set/i.test(k),
      ),
    hasTemperature:
      "temperature" in sensors && sensors.temperature !== undefined,
    hasHumidity: "humidity" in sensors && sensors.humidity !== undefined,
    hasAirQuality: "pm2_5" in sensors || "pm10" in sensors || "voc" in sensors,
  };
}

/**
 * Format capabilities for logging
 */
export function formatCapabilities(capabilities: DeviceCapabilities): string {
  return (
    Object.entries(capabilities)
      .filter(([, v]) => v)
      .map(([k]) => k.replace("has", ""))
      .join(", ") || "none"
  );
}

export type DeviceConfig = {
  id: string;
  name: string;
  model: string;
  serialNumber: string;
  room?: string;
  filterChangeLevel: number;
  targetHumidity?: number;
  // Optional manual override for the device state key used to set target humidity
  // Example values: "targethumidity", "humidity_target", "hum_target"
  targetHumidityAttribute?: string;
  // UI controls
  showFanTile?: boolean; // Show additional Fan tile (Humidifiers)
  showAutoTile?: boolean; // Auto on/off tile (Humidifiers)
  showNightModeTile?: boolean; // Night Mode on/off tile (Humidifiers, 2-in-1s)
  showDermaSenseTile?: boolean; // DermaSense on/off tile (2-in-1s)
  showWickDryTile?: boolean; // Wick drying on/off tile (Humidifiers, 2-in-1s)
  showNightLightTile?: boolean; // Night Light tile (Humidifiers)
  showMoodLightTile?: boolean; // Mood Light tile (2-in-1s)
  showDisplayTile?: boolean; // Display brightness tile (Humidifiers)
  showWaterTankTile?: boolean; // Water tank sensor (Humidifiers, 2-in-1s)
  defaultTargetHumidity?: number; // Preferred target if device does not expose writable target
  led: boolean;
  nightLight?: boolean; // Show night light control (Air Purifiers)
  airQualitySensor: boolean;
  co2Sensor: boolean;
  temperatureSensor: boolean;
  humiditySensor: boolean;
  germShield: boolean;
};

export enum Region {
  EU = "Default (all other regions)",
  AU = "Australia",
  CN = "China",
  US = "USA",
}

export const defaultConfig: Config = {
  name: "BlueAir Platform",
  uiDebug: false,
  verboseLogging: true,
  username: "",
  password: "",
  region: Region.EU,
  accountUuid: "",
  pollingInterval: 120,
  devices: [],
};

export const defaultDeviceConfig: DeviceConfig = {
  id: "",
  name: "",
  model: "",
  serialNumber: "",
  filterChangeLevel: 10,
  showFanTile: true,
  showAutoTile: true,
  showNightModeTile: true,
  showDermaSenseTile: true,
  showWickDryTile: true,
  showNightLightTile: true,
  showMoodLightTile: true,
  showDisplayTile: false,
  showWaterTankTile: false,
  defaultTargetHumidity: 60,
  led: true,
  nightLight: true,
  airQualitySensor: true,
  co2Sensor: true,
  temperatureSensor: true,
  humiditySensor: true,
  germShield: true,
};

export const PLATFORM_NAME = "BlueairHomebridgePlugin";
// The platform name of versions 1.2.10 to 1.2.21
export const FORMER_PLATFORM_NAME = "blueair-plugin";
export const PLUGIN_NAME = "homebridge-blueair-plugin";

/**
 * Generic debounce utility for HomeKit slider/control interactions.
 * Stores pending value and only executes action after delay with no new calls.
 */
export class Debouncer<T> {
  private timer?: ReturnType<typeof setTimeout>;
  private pendingValue?: T;

  constructor(
    private readonly delay: number,
    private readonly action: (value: T) => Promise<void>,
  ) {}

  /**
   * Schedule the action with the given value.
   * Cancels any pending execution and reschedules.
   */
  call(value: T): void {
    this.pendingValue = value;

    if (this.timer) {
      clearTimeout(this.timer);
    }

    this.timer = setTimeout(async () => {
      const valueToUse = this.pendingValue;
      if (valueToUse !== undefined) {
        this.pendingValue = undefined;
        await this.action(valueToUse);
      }
    }, this.delay);
  }

  /** Get the currently pending value (if any) */
  get pending(): T | undefined {
    return this.pendingValue;
  }

  /** Cancel any pending execution */
  cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pendingValue = undefined;
  }
}
