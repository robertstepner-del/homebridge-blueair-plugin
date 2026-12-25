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
} from "./api/BlueAirAwsApi";
import { Mutex } from "async-mutex";
import { AQI } from "./constants";
import { performance } from "node:perf_hooks";
import { HUMIDITY_TTL } from "./api/HumidityFeed";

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

    this.updateHumidity(device.sensorData.humidity, device.mqttHumidityAt);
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
      this.updateHumidity(undefined);
    }
  }

  // The sensor stream is independent of the REST poll and control-write mutex.
  updateHumidity(value: number | undefined, receivedAt?: number): void {
    clearTimeout(this.humidityTimer);
    this.humidityDeadline = undefined;
    if (receivedAt !== undefined) {
      const remaining = receivedAt + HUMIDITY_TTL - performance.now();
      if (remaining > 0) {
        this.humidityDeadline = receivedAt + HUMIDITY_TTL;
        this.humidityTimer = setTimeout(
          () => this.clearLiveHumidity(),
          Math.ceil(remaining),
        ).unref();
      } else {
        value = undefined;
      }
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

      const success = await new Promise<boolean>((resolve) => {
        this.once("setStateDone", resolve);
        this.emit("setState", {
          id: this.id,
          name: this.name,
          attribute,
          value,
        });
      });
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

  public async updateState(newState: BlueAirDeviceStatus) {
    const changedState: Partial<BlueAirDeviceState> = {};
    const changedSensorData: Partial<BlueAirSensorDataWithAqi> = {};
    this.hardware = newState.hardware ?? this.hardware;

    for (const [k, v] of Object.entries(newState.state)) {
      if (this.state[k] !== v) {
        changedState[k] = v;
      }
    }
    for (const [k, v] of Object.entries(newState.sensorData)) {
      if (k === "humidity") {
        this.updateHumidity(
          newState.sensorData.humidity,
          newState.mqttHumidityAt,
        );
      } else if (this.sensorData[k] !== v) {
        changedSensorData[k] = v;
      }
    }
    if (["pm2_5", "pm10", "voc"].some((key) => key in changedSensorData)) {
      // Rate the air on the new readings, not on the ones they replace
      const aqi = this.calculateAqi({
        ...this.sensorData,
        ...changedSensorData,
      });
      if (aqi !== this.sensorData.aqi) {
        changedSensorData.aqi = aqi;
      }
    }
    await this.notifyStateUpdate(changedState, changedSensorData);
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
