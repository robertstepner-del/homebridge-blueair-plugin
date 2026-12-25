/**
 * Humidifier controls that show as their own tiles in the Home app.
 *
 * Home draws every service of one accessory in a single control sheet, so each
 * of these controls is a separate accessory.
 */

import type { API, PlatformAccessory } from "homebridge";
import type { BlueAirDevice } from "./device";
import { DeviceConfig } from "./utils";

export type TileKind = "Auto" | "NightMode" | "NightLight" | "Display";

export type TileAccessories = Partial<Record<TileKind, PlatformAccessory>>;

type TileDefinition = {
  kind: TileKind;
  name: string;
  /** State that the device must report for the tile to work. */
  state: string;
  isEnabled: (config: DeviceConfig) => boolean;
};

const TILES: TileDefinition[] = [
  {
    kind: "Auto",
    name: "Auto",
    state: "automode",
    isEnabled: (config) => config.showAutoTile !== false,
  },
  {
    kind: "NightMode",
    name: "Night Mode",
    state: "nightmode",
    isEnabled: (config) => config.showNightModeTile !== false,
  },
  {
    kind: "NightLight",
    name: "Night Light",
    state: "nlbrightness",
    isEnabled: (config) => config.showNightLightTile !== false,
  },
  {
    kind: "Display",
    name: "Display",
    state: "brightness",
    isEnabled: (config) => config.showDisplayTile === true,
  },
];

/** The id of the device that an accessory belongs to, if it is a tile. */
export function getTileDevice(accessory: PlatformAccessory) {
  return accessory.context?.tileOf as string | undefined;
}

/**
 * Find the tiles of a humidifier in the cache, or create them. New ones still
 * have to be registered once their services are set up.
 */
export function prepareTiles(
  api: API,
  cached: PlatformAccessory[],
  device: BlueAirDevice,
  config: DeviceConfig,
): { tiles: TileAccessories; created: PlatformAccessory[] } {
  const tiles: TileAccessories = {};
  const created: PlatformAccessory[] = [];

  for (const { kind, name, state, isEnabled } of TILES) {
    if (!isEnabled(config)) {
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
    } else if (state in device.state) {
      const accessory = new api.platformAccessory(displayName, uuid);
      accessory.context.tileOf = device.id;
      tiles[kind] = accessory;
      created.push(accessory);
    }
  }
  return { tiles, created };
}
