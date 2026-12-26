/**
 * Controls of humidifiers and 2-in-1s that are their own tiles in the Home app.
 *
 * Home draws every service of one accessory in a single control sheet, so each
 * of these controls is a separate accessory.
 */

import type { API, PlatformAccessory } from "homebridge";
import type { BlueAirDeviceState } from "./api/BlueAirAwsApi";
import type { BlueAirDevice } from "./device";
import { getModeControls } from "./modes";
import { DeviceConfig } from "./utils";

export type TileKind =
  | "Humidifier"
  | "Auto"
  | "NightMode"
  | "DermaSense"
  | "WickDry"
  | "NightLight"
  | "MoodLight"
  | "Display"
  | "WaterTank";

/** "combo" is a 2-in-1, which purifies and humidifies at the same time. */
export type TiledDevice = "humidifier" | "combo";

export type TileAccessories = Partial<Record<TileKind, PlatformAccessory>>;

type TileDefinition = {
  kind: TileKind;
  name: string;
  devices: TiledDevice[];
  isSupported: (state: BlueAirDeviceState) => boolean;
  isEnabled: (config: DeviceConfig) => boolean;
};

const TILES: TileDefinition[] = [
  {
    kind: "Humidifier",
    name: "Humidifier",
    devices: ["combo"],
    isSupported: () => true,
    isEnabled: () => true,
  },
  {
    kind: "Auto",
    name: "Auto",
    // A 2-in-1 has Auto in the menu of its purifier
    devices: ["humidifier"],
    isSupported: (state) => "automode" in state,
    isEnabled: (config) => config.showAutoTile !== false,
  },
  {
    kind: "NightMode",
    name: "Night Mode",
    devices: ["humidifier", "combo"],
    isSupported: (state) =>
      "nightmode" in state || getModeControls(state).humidifier !== undefined,
    isEnabled: (config) => config.showNightModeTile !== false,
  },
  {
    kind: "DermaSense",
    name: "DermaSense",
    devices: ["combo"],
    isSupported: () => true,
    isEnabled: (config) => config.showDermaSenseTile !== false,
  },
  {
    kind: "WickDry",
    name: "Wick Dry",
    devices: ["humidifier", "combo"],
    isSupported: (state) => "wickdrys" in state,
    isEnabled: (config) => config.showWickDryTile !== false,
  },
  {
    kind: "NightLight",
    name: "Night Light",
    devices: ["humidifier"],
    isSupported: (state) => "nlbrightness" in state,
    isEnabled: (config) => config.showNightLightTile !== false,
  },
  {
    // The same state as the night light of a humidifier
    kind: "MoodLight",
    name: "Mood Light",
    devices: ["combo"],
    isSupported: (state) => "nlbrightness" in state,
    isEnabled: (config) => config.showMoodLightTile !== false,
  },
  {
    kind: "Display",
    name: "Display",
    devices: ["humidifier"],
    isSupported: (state) => "brightness" in state,
    isEnabled: (config) => config.showDisplayTile === true,
  },
  {
    kind: "WaterTank",
    name: "Water Tank",
    devices: ["humidifier", "combo"],
    isSupported: (state) => "wlevel" in state || "wshortage" in state,
    isEnabled: (config) => config.showWaterTankTile === true,
  },
];

/** The id of the device that an accessory belongs to, if it is a tile. */
export function getTileDevice(accessory: PlatformAccessory) {
  return accessory.context?.tileOf as string | undefined;
}

/**
 * Find the tiles of a device in the cache, or create them. New ones still
 * have to be registered once their services are set up.
 */
export function prepareTiles(
  api: API,
  cached: PlatformAccessory[],
  device: BlueAirDevice,
  config: DeviceConfig,
  type: TiledDevice,
): { tiles: TileAccessories; created: PlatformAccessory[] } {
  const tiles: TileAccessories = {};
  const created: PlatformAccessory[] = [];

  for (const { kind, name, devices, isSupported, isEnabled } of TILES) {
    if (!devices.includes(type) || !isEnabled(config)) {
      continue;
    }
    // Home cuts long names off at the end, so what the tile does comes first
    const displayName = `${name} ${config.name || device.name}`;
    const uuid = api.hap.uuid.generate(`${device.id}:tile:${kind}`);
    const existing = cached.find((accessory) => accessory.UUID === uuid);

    // A cached tile stays even if its state is missing from this status, or
    // its room and automations would be lost
    if (existing) {
      existing.displayName = displayName;
      tiles[kind] = existing;
    } else if (isSupported(device.state)) {
      const accessory = new api.platformAccessory(displayName, uuid);
      accessory.context.tileOf = device.id;
      tiles[kind] = accessory;
      created.push(accessory);
    }
  }
  return { tiles, created };
}
