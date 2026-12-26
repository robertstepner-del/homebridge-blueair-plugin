/**
 * BlueAirDevice - State management model for BlueAir devices
 *
 * This class acts as a bridge between the platform (API) and accessories (HomeKit).
 * It holds device state, calculates AQI, and emits events for state changes.
 */

import EventEmitter from "events";
import {
  BlueAirDeviceSensorData,
  BlueAirDeviceState,
  BlueAirDeviceStatus,
  FullBlueAirDeviceState,
  validHumidity,
} from "./api/BlueAirAwsApi";
import { Mutex } from "async-mutex";
import { AQI } from "./constants";
import { performance } from "node:perf_hooks";
import { LIVE_TTL } from "./api/LiveFeed";

// Right after a change the cloud reports the old value once more, before the
// device has acted on it
const WRITE_ECHO_TIME = 10_000;
// The status can lag behind the live feed
const STATUS_LAG = 10_000;

/** A change that the live feed can still contradict. */
type RecentChange = {
  replaced: Set<unknown>;
  /** The replaced value that the feed reported last. */
  held?: number | boolean;
  timer?: NodeJS.Timeout;
};

export type BlueAirSensorDataWithAqi = BlueAirDeviceSensorData & {
  aqi?: number;
};

type PendingChanges = {
  state: Partial<BlueAirDeviceState>;
  sensorData: Partial<BlueAirSensorDataWithAqi>;
};

interface BlueAirDeviceEvents {
  stateUpdated: (changedStates: Partial<FullBlueAirDeviceState>) => void;
  setState: (data: {
    id: string;
    name: string;
    attribute: string;
    value: number | boolean;
  }) => void;
  setStateDone: (success: boolean) => void;
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface BlueAirDevice {
  on<K extends keyof BlueAirDeviceEvents>(
    event: K,
    listener: BlueAirDeviceEvents[K],
  ): this;
  emit<K extends keyof BlueAirDeviceEvents>(
    event: K,
    ...args: Parameters<BlueAirDeviceEvents[K]>
  ): boolean;
  once<K extends keyof BlueAirDeviceEvents>(
    event: K,
    listener: BlueAirDeviceEvents[K],
  ): this;
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class BlueAirDevice extends EventEmitter {
  public state: BlueAirDeviceState;
  public sensorData: BlueAirSensorDataWithAqi;

  public readonly id: string;
  public readonly name: string;
  /** Hardware code, such as "high_1.5" for the Protect models. */
  public hardware?: string;

  private mutex: Mutex;
  private currentChanges: PendingChanges;
  private humidityTimer?: NodeJS.Timeout;
  private humidityDeadline?: number;
  /** When the live feed last reported each state and reading. */
  private readonly liveAt = new Map<string, number>();
  private readonly recentChanges = new Map<string, RecentChange>();

  constructor(device: BlueAirDeviceStatus) {
    super();
    this.id = device.id;
    this.name = device.name;
    this.hardware = device.hardware;

    this.state = device.state;
    this.sensorData = {
      ...device.sensorData,
      aqi: undefined,
    };
    this.sensorData.aqi = this.calculateAqi(this.sensorData);

    this.mutex = new Mutex();
    this.currentChanges = {
      state: {},
      sensorData: {},
    };
  }

  get humidity(): number | undefined {
    if (
      this.humidityDeadline !== undefined &&
      performance.now() >= this.humidityDeadline
    ) {
      return undefined;
    }
    return this.sensorData.humidity;
  }

  clearLiveHumidity(): void {
    if (this.humidityDeadline !== undefined) {
      this.liveAt.delete("humidity");
      this.updateHumidity(undefined);
    }
  }

  /** Take over readings from the live feed, which is ahead of the status. */
  applyLiveReadings(readings: BlueAirDeviceSensorData): void {
    const now = performance.now();
    const { humidity, ...others } = readings;
    if (validHumidity(humidity)) {
      this.liveAt.set("humidity", now);
      this.updateHumidity(humidity, true);
    }
    const changes: Partial<BlueAirSensorDataWithAqi> = {};
    for (const [k, v] of Object.entries(others)) {
      this.liveAt.set(k, now);
      if (this.sensorData[k] !== v) {
        changes[k] = v;
      }
    }
    this.addAqi(changes);
    if (Object.keys(changes).length > 0) {
      this.sensorData = { ...this.sensorData, ...changes };
      this.emit("stateUpdated", changes);
    }
  }

  /**
   * Take over states from the live feed. The status tells which states a device
   * has, and with them what kind of device it is, so others are left out.
   */
  applyLiveStates(states: Record<string, unknown>): void {
    const now = performance.now();
    const changes: Partial<BlueAirDeviceState> = {};
    for (const [k, v] of Object.entries(states)) {
      if (
        (typeof v !== "number" && typeof v !== "boolean") ||
        typeof v !== typeof this.state[k]
      ) {
        continue;
      }
      const recent = this.recentChanges.get(k);
      if (recent) {
        const isEcho = v !== this.state[k] && recent.replaced.has(v);
        recent.held = isEcho ? v : undefined;
        if (isEcho) {
          continue;
        }
      }
      this.liveAt.set(k, now);
      // A value still waiting in the queue is older than this one
      if (this.state[k] !== v || k in this.currentChanges.state) {
        delete this.currentChanges.state[k];
        changes[k] = v;
      }
    }
    if (Object.keys(changes).length > 0) {
      this.state = { ...this.state, ...changes };
      this.emit("stateUpdated", changes);
    }
  }

  private startChange(attribute: string): RecentChange {
    const recent: RecentChange = this.recentChanges.get(attribute) ?? {
      replaced: new Set(),
    };
    clearTimeout(recent.timer);
    recent.replaced.add(this.state[attribute]);
    this.recentChanges.set(attribute, recent);
    return recent;
  }

  /** If the feed still has the old value after a while, it is right. */
  private settleChange(attribute: string, recent: RecentChange): void {
    recent.timer = setTimeout(() => {
      this.recentChanges.delete(attribute);
      if (recent.held !== undefined) {
        this.applyLiveStates({ [attribute]: recent.held });
        // It came in before this moment, so the next status goes ahead of it
        this.liveAt.delete(attribute);
      }
    }, WRITE_ECHO_TIME).unref();
  }

  /** A live value is dropped after a while without a new one. */
  private updateHumidity(value: number | undefined, isLive = false): void {
    clearTimeout(this.humidityTimer);
    this.humidityDeadline = undefined;
    if (isLive) {
      this.humidityDeadline = performance.now() + LIVE_TTL;
      this.humidityTimer = setTimeout(
        () => this.clearLiveHumidity(),
        LIVE_TTL,
      ).unref();
    }
    if (this.sensorData.humidity !== value) {
      this.sensorData.humidity = value;
      this.emit("stateUpdated", { humidity: value });
    }
  }

  private hasChanges(changes: PendingChanges): boolean {
    return (
      Object.keys(changes.state).length > 0 ||
      Object.keys(changes.sensorData).length > 0
    );
  }

  private async notifyStateUpdate(
    newState?: Partial<BlueAirDeviceState>,
    newSensorData?: Partial<BlueAirDeviceSensorData>,
  ) {
    this.currentChanges = {
      state: {
        ...this.currentChanges.state,
        ...newState,
      },
      sensorData: {
        ...this.currentChanges.sensorData,
        ...newSensorData,
      },
    };

    const release = await this.mutex.acquire();
    try {
      const changesToApply = this.currentChanges;
      this.currentChanges = { state: {}, sensorData: {} };

      if (this.hasChanges(changesToApply)) {
        this.state = { ...this.state, ...changesToApply.state };
        this.sensorData = { ...this.sensorData, ...changesToApply.sensorData };
        this.emit("stateUpdated", {
          ...changesToApply.state,
          ...changesToApply.sensorData,
        });
      }
    } finally {
      release();
    }
  }

  /**
   * Request a state change on the device.
   * Emits "setState" event for the platform to handle the API call.
   * Waits for "setStateDone" before updating local state.
   * Resolves to false if the change could not be made.
   */
  public async setState(
    attribute: string,
    value: number | boolean,
    force = false,
  ): Promise<boolean> {
    const newState: Partial<BlueAirDeviceState> = { [attribute]: value };
    // One change at a time, so each "setStateDone" belongs to its own request
    const release = await this.mutex.acquire();
    try {
      // Skip if value is unchanged
      if (this.state[attribute] === value && !force) {
        return true;
      }

      const recent = this.startChange(attribute);
      const success = await new Promise<boolean>((resolve) => {
        this.once("setStateDone", resolve);
        this.emit("setState", {
          id: this.id,
          name: this.name,
          attribute,
          value,
        });
      });
      this.settleChange(attribute, recent);
      if (!success) {
        return false;
      }
      this.state = { ...this.state, ...newState };
    } finally {
      release();
    }

    await this.notifyStateUpdate(newState);
    return true;
  }

  /** Take over a status, except for what the live feed has a newer value of. */
  public async updateState(newState: BlueAirDeviceStatus, askedAt: number) {
    const changedState: Partial<BlueAirDeviceState> = {};
    const changedSensorData: Partial<BlueAirSensorDataWithAqi> = {};
    this.hardware = newState.hardware ?? this.hardware;

    const now = performance.now();
    const liveAt = (key: string) => this.liveAt.get(key) ?? -Infinity;

    for (const [k, v] of Object.entries(newState.state)) {
      if (this.state[k] !== v && liveAt(k) < askedAt - STATUS_LAG) {
        changedState[k] = v;
      }
    }
    for (const [k, v] of Object.entries(newState.sensorData)) {
      if (now - liveAt(k) < LIVE_TTL) {
        continue;
      }
      if (k === "humidity") {
        this.updateHumidity(newState.sensorData.humidity);
      } else if (this.sensorData[k] !== v) {
        changedSensorData[k] = v;
      }
    }
    this.addAqi(changedSensorData);
    await this.notifyStateUpdate(changedState, changedSensorData);
  }

  /** Rates the air on the new readings, not on the ones they replace. */
  private addAqi(changes: Partial<BlueAirSensorDataWithAqi>): void {
    if (["pm2_5", "pm10", "voc"].some((key) => key in changes)) {
      const aqi = this.calculateAqi({ ...this.sensorData, ...changes });
      if (aqi !== this.sensorData.aqi) {
        changes.aqi = aqi;
      }
    }
  }

  private calculateAqi(
    sensorData: BlueAirDeviceSensorData,
  ): number | undefined {
    if (
      sensorData.pm2_5 === undefined &&
      sensorData.pm10 === undefined &&
      sensorData.voc === undefined
    ) {
      return undefined;
    }

    const pm2_5 = Math.round((sensorData.pm2_5 || 0) * 10) / 10;
    const pm10 = sensorData.pm10 || 0;
    const voc = sensorData.voc || 0;

    const aqi_pm2_5 = this.calculateAqiForSensor(pm2_5, "PM2_5");
    const aqi_pm10 = this.calculateAqiForSensor(pm10, "PM10");
    const aqi_voc = this.calculateAqiForSensor(voc, "VOC");

    return Math.max(aqi_pm2_5, aqi_pm10, aqi_voc);
  }

  private calculateAqiForSensor(value: number, sensor: string) {
    const levels = AQI[sensor];
    // A value between two ranges belongs to the higher one
    for (let i = 0; i < levels.AQI_LO.length; i++) {
      if (value <= levels.CONC_HI[i]) {
        const aqi =
          ((levels.AQI_HI[i] - levels.AQI_LO[i]) /
            (levels.CONC_HI[i] - levels.CONC_LO[i])) *
            (value - levels.CONC_LO[i]) +
          levels.AQI_LO[i];
        return Math.max(levels.AQI_LO[i], Math.round(aqi));
      }
    }
    // Above the scale
    return levels.AQI_HI[levels.AQI_HI.length - 1];
  }
}
