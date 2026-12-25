import { validHumidity } from "./api/HumidityFeed";
import { FullBlueAirDeviceState } from "./api/BlueAirAwsApi";
import {
  CharacteristicValue,
  PlatformAccessory,
  Service,
  Characteristic,
  WithUUID,
} from "homebridge";
import {
  DeviceConfig,
  DeviceCapabilities,
  detectCapabilities,
  formatCapabilities,
  Debouncer,
} from "./utils";
import {
  HUMIDITY_MIN,
  HUMIDITY_MAX,
  FAN_SPEED_LEVELS,
  FAN_SPEED_HOMEKIT_STEP,
  NL_LEVELS,
  NL_HOMEKIT_STEP,
  DEBOUNCE_DELAY_MS,
  AQI_THRESHOLDS,
  fanSpeedHomeKitToDevice,
  fanSpeedDeviceToHomeKit,
  nlDeviceToHomeKit,
  nlHomeKitToDevice,
  nlDeviceToName,
} from "./constants";
import { BlueAirDevice } from "./device";
import type { BlueAirPlatform } from "./platform";

// Re-export BlueAirDevice for backward compatibility
export { BlueAirDevice } from "./device";

type DeviceType = "humidifier" | "air-purifier";

export class BlueAirAccessory {
  private service!: Service;
  private fanService?: Service;
  private humidifierService?: Service;
  private readonly filters: { service: Service; state: string }[] = [];
  private readonly optionalServices = new Map<string, Service>();
  private deviceType: DeviceType;
  private humidityAutoControlEnabled = false;
  private lastManualOverride = 0;
  private lastAutoAdjust = 0;
  private loggedNoWritableTargetHumidity = false;

  // Track last brightness for LED on/off toggle
  private lastBrightness: number;
  private lastHumidity: number;

  // Debouncers for HomeKit slider interactions
  private fanSpeedDebouncer: Debouncer<{
    speed: number;
    isNightMode: boolean;
    isStandby: boolean;
    hkSpeed: number;
  }>;

  private nlBrightnessDebouncer: Debouncer<number>;
  private humidityDebouncer: Debouncer<number>;

  // Dynamic capabilities detected from device state keys
  private capabilities: DeviceCapabilities;

  constructor(
    protected readonly platform: BlueAirPlatform,
    protected readonly accessory: PlatformAccessory,
    protected readonly device: BlueAirDevice,
    protected readonly configDev: DeviceConfig,
    deviceType: DeviceType = "air-purifier",
  ) {
    this.deviceType = deviceType;

    // Initialize last brightness from device state
    this.lastBrightness = this.device.state.brightness || 0;

    // The cache keeps the last reading over a restart
    const { CurrentRelativeHumidity } = this.platform.Characteristic;
    const cachedHumidity = this.accessory.services
      .filter((service) => service.testCharacteristic(CurrentRelativeHumidity))
      .map((s) => s.getCharacteristic(CurrentRelativeHumidity).value);
    this.lastHumidity = Number(cachedHumidity.find(Boolean) ?? 0);

    // Initialize debouncers
    this.fanSpeedDebouncer = new Debouncer(
      DEBOUNCE_DELAY_MS,
      this.executeFanSpeedChange.bind(this),
    );
    this.nlBrightnessDebouncer = new Debouncer(DEBOUNCE_DELAY_MS, (value) =>
      this.executeNlBrightnessChange(value).catch(this.logError),
    );
    this.humidityDebouncer = new Debouncer(DEBOUNCE_DELAY_MS, (value) =>
      this.executeHumidityChange(value).catch(this.logError),
    );

    this.capabilities = detectCapabilities(
      this.device.state,
      this.device.sensorData,
    );
    this.logCapabilities();
    this.setupAccessoryInformation();
    this.setupMainService();
    this.setupOptionalServices();
    this.updateCurrentHumidity();
    this.device.on("stateUpdated", this.updateCharacteristics.bind(this));
  }

  // Catches failures of work that runs outside a HomeKit request
  private logError = (error: unknown) => {
    this.platform.log.error(`[${this.device.name}] ${error}`);
  };

  private logCapabilities() {
    this.platform.log.info(
      `[${this.device.name}] Detected capabilities: ${formatCapabilities(this.capabilities)}`,
    );
  }

  private setupAccessoryInformation() {
    const typeLabel =
      this.deviceType === "humidifier" ? "Humidifier" : "Purifier";
    this.accessory
      .getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, "BlueAir")
      .setCharacteristic(
        this.platform.Characteristic.Model,
        this.configDev.model || `BlueAir ${typeLabel}`,
      )
      .setCharacteristic(
        this.platform.Characteristic.SerialNumber,
        this.configDev.serialNumber || "BlueAir Device",
      );

    if (this.configDev.room) {
      this.accessory.displayName = `${this.configDev.name} ${this.configDev.room}`;
    }

    this.platform.log.info(
      `[${this.configDev.name}] Initializing ${typeLabel} accessory (Model: ${this.configDev.model || "Unknown"})`,
    );
  }

  private setupMainService() {
    if (this.deviceType === "humidifier") {
      this.setupHumidifierService();
    } else {
      this.setupAirPurifierService();
    }

    // Common setup for all device types
    this.setupCommonServiceCharacteristics();
  }

  /**
   * Setup characteristics common to both Air Purifier and Humidifier services
   */
  private setupCommonServiceCharacteristics() {
    const C = this.platform.Characteristic;

    // Active state
    this.service
      .getCharacteristic(C.Active)
      .onGet(this.getActive.bind(this))
      .onSet(this.setActive.bind(this));

    // Lock physical controls (child lock)
    this.service
      .getCharacteristic(C.LockPhysicalControls)
      .onGet(this.getLockPhysicalControls.bind(this))
      .onSet(this.setLockPhysicalControls.bind(this));

    // Rotation speed (fan speed) - discrete steps matching device capability
    this.service
      .getCharacteristic(C.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 100, minStep: FAN_SPEED_HOMEKIT_STEP })
      .onGet(this.getRotationSpeed.bind(this))
      .onSet(this.setRotationSpeed.bind(this));

    // Filter maintenance service. Humidifiers have a wick in place of a filter.
    const filterService =
      this.accessory.getService(this.platform.Service.FilterMaintenance) ||
      this.accessory.addService(this.platform.Service.FilterMaintenance);
    this.setupFilter(
      filterService,
      "filterusage" in this.device.state ? "filterusage" : "wickusage",
    );

    // Link for grouping in Home app
    this.service.addLinkedService(filterService);
  }

  /** Show the life left of a filter. The state holds the share used up. */
  private setupFilter(service: Service, state: string) {
    const C = this.platform.Characteristic;
    this.filters.push({ service, state });
    service
      .getCharacteristic(C.FilterChangeIndication)
      .onGet(() => this.getFilterChangeIndication(state));
    service
      .getCharacteristic(C.FilterLifeLevel)
      .onGet(() => this.getFilterLifeLevel(state));
  }

  private setupAirPurifierService() {
    // A device that was set up as a humidifier before keeps those services in
    // the cache
    this.removeCachedService(this.platform.Service.HumidifierDehumidifier);
    this.removeCachedService(this.platform.Service.Fanv2);

    this.service =
      this.accessory.getService(this.platform.Service.AirPurifier) ||
      this.accessory.addService(this.platform.Service.AirPurifier);

    this.service.setCharacteristic(
      this.platform.Characteristic.Name,
      this.configDev.name,
    );

    this.service
      .getCharacteristic(this.platform.Characteristic.CurrentAirPurifierState)
      .onGet(this.getCurrentAirPurifierState.bind(this));

    this.service
      .getCharacteristic(this.platform.Characteristic.TargetAirPurifierState)
      .onGet(this.getTargetAirPurifierState.bind(this))
      .onSet(this.setTargetAirPurifierState.bind(this));

    this.setupPurifierHumidity();
  }

  /** Add humidity to the purifier's controls, which HomeKit does not list. */
  private setupPurifierHumidity() {
    const { CurrentRelativeHumidity } = this.platform.Characteristic;
    if (this.capabilities.hasHumidity) {
      this.service.addOptionalCharacteristic(CurrentRelativeHumidity);
      this.service
        .getCharacteristic(CurrentRelativeHumidity)
        .onGet(this.getCurrentRelativeHumidity.bind(this));
    }
  }

  private setupHumidifierService() {
    // A device that was set up as an air purifier before keeps that service
    this.removeCachedService(this.platform.Service.AirPurifier);

    this.service =
      this.accessory.getService(this.platform.Service.HumidifierDehumidifier) ||
      this.accessory.addService(this.platform.Service.HumidifierDehumidifier);

    this.service.setCharacteristic(
      this.platform.Characteristic.Name,
      this.configDev.name,
    );

    this.setupHumidifierCharacteristics(this.service);

    // Optional separate Fan tile for Home app visibility
    if (this.configDev.showFanTile !== false) {
      this.setupFanService();
    } else {
      this.removeCachedService(this.platform.Service.Fanv2);
    }
  }

  private removeCachedService(serviceConstructor: WithUUID<typeof Service>) {
    const cached = this.accessory.getService(serviceConstructor);
    if (cached) {
      this.accessory.removeService(cached);
    }
  }

  private setupHumidifierCharacteristics(service: Service) {
    this.humidifierService = service;

    service
      .getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
      .onGet(this.getCurrentRelativeHumidity.bind(this));

    // RelativeHumidityHumidifierThreshold for target humidity
    service
      .getCharacteristic(
        this.platform.Characteristic.RelativeHumidityHumidifierThreshold,
      )
      .setProps({ minValue: 0, maxValue: 100, minStep: 1 })
      .onGet(this.getTargetRelativeHumidity.bind(this))
      .onSet(this.setTargetRelativeHumidity.bind(this));

    service
      .getCharacteristic(
        this.platform.Characteristic.CurrentHumidifierDehumidifierState,
      )
      .onGet(this.getCurrentHumidifierState.bind(this));

    // Lock to HUMIDIFIER mode only
    service
      .getCharacteristic(
        this.platform.Characteristic.TargetHumidifierDehumidifierState,
      )
      .updateValue(
        this.platform.Characteristic.TargetHumidifierDehumidifierState
          .HUMIDIFIER,
      )
      .setProps({
        validValues: [
          this.platform.Characteristic.TargetHumidifierDehumidifierState
            .HUMIDIFIER,
        ],
      })
      .onGet(this.getTargetHumidifierState.bind(this))
      .onSet(this.setTargetHumidifierState.bind(this));

    // Water level
    service
      .getCharacteristic(this.platform.Characteristic.WaterLevel)
      .onGet(this.getWaterLevel.bind(this));
  }

  /**
   * Setup separate Fan service for humidifiers (optional)
   */
  private setupFanService() {
    const C = this.platform.Characteristic;

    this.fanService =
      this.accessory.getService(this.platform.Service.Fanv2) ||
      this.accessory.addService(this.platform.Service.Fanv2, "Fan", "Fan");

    this.fanService.setCharacteristic(C.Name, this.configDev.name + " Fan");

    this.fanService
      .getCharacteristic(C.Active)
      .onGet(this.getActive.bind(this))
      .onSet(this.setActive.bind(this));

    this.fanService
      .getCharacteristic(C.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 100, minStep: FAN_SPEED_HOMEKIT_STEP })
      .onGet(this.getRotationSpeed.bind(this))
      .onSet(this.setRotationSpeed.bind(this));

    // Link for better UI grouping
    this.service.addLinkedService(this.fanService);
  }

  /**
   * Helper to set up or remove an optional service based on config.
   * Returns the service if enabled, undefined otherwise.
   *
   * Note: By default, optional services are NOT linked to the primary service.
   * This means they appear as separate tiles in the Home app, which provides
   * a cleaner UX than stacked controls in the main control popup.
   * The primary service (purifier/humidifier) handles the main device controls.
   */
  private setupOptionalService(
    serviceConstructor: WithUUID<typeof Service>,
    subtype: string,
    displayName: string,
    enabled: boolean,
    configure: (service: Service, isNew: boolean) => void,
    linkToMain = false, // Set to true to link service to primary (shows in control popup)
  ): Service | undefined {
    const existingService = this.accessory.getServiceById(
      serviceConstructor,
      subtype,
    );

    if (enabled) {
      const service =
        existingService ??
        this.accessory.addService(
          serviceConstructor,
          `${this.device.name} ${displayName}`,
          subtype,
        );
      service.setCharacteristic(
        this.platform.Characteristic.Name,
        `${this.device.name} ${displayName}`,
      );
      configure(service, !existingService);
      this.optionalServices.set(subtype, service);
      // Only link if explicitly requested
      if (linkToMain) {
        this.service.addLinkedService(service);
      }
      return service;
    } else if (existingService) {
      // Remove any existing link before removing service
      try {
        this.service.removeLinkedService(existingService);
      } catch {
        // Ignore if not linked
      }
      this.accessory.removeService(existingService);
      this.optionalServices.delete(subtype);
    }
    return undefined;
  }

  private setupOptionalServices() {
    const C = this.platform.Characteristic;
    const S = this.platform.Service;
    // Only name a new service, so that a name given in the Home app stays
    const nameNew = (svc: Service, isNew: boolean, name: string) => {
      if (isNew) {
        svc.addOptionalCharacteristic(C.ConfiguredName);
        svc.setCharacteristic(C.ConfiguredName, `${this.device.name} ${name}`);
      }
    };

    // Remove legacy "Led" service from cache (renamed to DisplayBrightness)
    this.setupOptionalService(
      S.Lightbulb,
      "Led",
      "Led",
      false, // Always remove - replaced by DisplayBrightness
      () => {},
    );

    // Display brightness - only if device has brightness capability
    this.setupOptionalService(
      S.Lightbulb,
      "DisplayBrightness",
      "Display Brightness",
      this.capabilities.hasBrightness && this.configDev.led !== false,
      (svc, isNew) => {
        nameNew(svc, isNew, "Display");
        svc
          .getCharacteristic(C.On)
          .onGet(this.getDisplayOn.bind(this))
          .onSet(this.setDisplayOn.bind(this));
        svc
          .getCharacteristic(C.Brightness)
          .onGet(this.getDisplayBrightness.bind(this))
          .onSet(this.setDisplayBrightness.bind(this));
      },
    );

    // Night light brightness - only if device has nlbrightness capability
    this.setupOptionalService(
      S.Lightbulb,
      "NightLight",
      "Night Light",
      this.capabilities.hasNightLight && this.configDev.nightLight !== false,
      (svc, isNew) => {
        nameNew(svc, isNew, "Night Light");
        svc
          .getCharacteristic(C.On)
          .onGet(this.getNightLightOn.bind(this))
          .onSet(this.setNightLightOn.bind(this));
        svc
          .getCharacteristic(C.Brightness)
          .setProps({ minValue: 0, maxValue: 100, minStep: NL_HOMEKIT_STEP })
          .onGet(this.getNightLightBrightness.bind(this))
          .onSet(this.setNightLightBrightness.bind(this));
      },
    );

    // Temperature sensor - only if device has temperature data
    this.setupOptionalService(
      S.TemperatureSensor,
      "Temperature",
      "Temperature",
      this.configDev.temperatureSensor !== false &&
        (this.capabilities.hasTemperature ||
          this.isCached(S.TemperatureSensor, "Temperature")),
      (svc) => {
        // Until the first reading arrives, keep the last one that HomeKit got
        const temperature = svc.getCharacteristic(C.CurrentTemperature);
        temperature.onGet(() =>
          this.device.sensorData.temperature === undefined
            ? temperature.value ?? 0
            : this.getCurrentTemperature(),
        );
      },
    );

    // Night mode switch removed - night mode is triggered automatically when fan speed is low
    this.setupOptionalService(
      S.Switch,
      "NightMode",
      "Night Mode",
      false, // Always remove
      () => {},
    );

    // Humidity sensor - only if device has humidity data
    this.setupOptionalService(
      S.HumiditySensor,
      "Humidity",
      "Humidity",
      this.configDev.humiditySensor !== false &&
        (this.capabilities.hasHumidity ||
          this.isCached(S.HumiditySensor, "Humidity")),
      (svc) =>
        svc
          .getCharacteristic(C.CurrentRelativeHumidity)
          .onGet(this.getCurrentRelativeHumidity.bind(this)),
    );

    // Air quality sensor - only if device has air quality data
    this.setupOptionalService(
      S.AirQualitySensor,
      "AirQuality",
      "Air Quality",
      this.configDev.airQualitySensor !== false &&
        (this.capabilities.hasAirQuality ||
          this.isCached(S.AirQualitySensor, "AirQuality")),
      (svc) => {
        svc
          .getCharacteristic(C.AirQuality)
          .onGet(this.getAirQuality.bind(this));
        for (const [reading, density] of this.getDensities()) {
          if (this.device.sensorData[reading] !== undefined) {
            svc
              .getCharacteristic(density)
              .onGet(() => this.getDensity(reading));
          } else if (
            this.capabilities.hasAirQuality &&
            svc.testCharacteristic(density)
          ) {
            // The device has no such sensor, and a 0 would look like a reading
            svc.removeCharacteristic(svc.getCharacteristic(density));
          }
        }
      },
    );

    // Germ shield switch - only if device has germshield capability
    this.setupOptionalService(
      S.Switch,
      "GermShield",
      "Germ Shield",
      this.capabilities.hasGermShield && this.configDev.germShield !== false,
      (svc, isNew) => {
        nameNew(svc, isNew, "Germ Shield");
        svc
          .getCharacteristic(C.On)
          .onGet(this.getGermShield.bind(this))
          .onSet(this.setGermShield.bind(this));
      },
    );
  }

  private getDensities() {
    const C = this.platform.Characteristic;
    return [
      ["pm2_5", C.PM2_5Density],
      ["pm10", C.PM10Density],
      ["voc", C.VOCDensity],
    ] as const;
  }

  // A sensor added before stays while its reading is missing, as in the first
  // reply after a restart. Removing it would lose its room and automations.
  private isCached(type: WithUUID<typeof Service>, subtype: string): boolean {
    return this.accessory.getServiceById(type, subtype) !== undefined;
  }

  /** Add the services for states and readings that were missing at startup. */
  private updateCapabilities() {
    const capabilities = detectCapabilities(
      this.device.state,
      this.device.sensorData,
    );
    capabilities.hasHumidity ||= this.capabilities.hasHumidity;
    const keys = Object.keys(capabilities) as (keyof DeviceCapabilities)[];
    if (keys.every((key) => capabilities[key] === this.capabilities[key])) {
      return;
    }
    this.capabilities = capabilities;
    this.logCapabilities();
    if (this.deviceType === "air-purifier") {
      this.setupPurifierHumidity();
    }
    this.setupOptionalServices();
  }

  /** Helper to get an optional service by subtype */
  private getOptionalService(subtype: string): Service | undefined {
    return this.optionalServices.get(subtype);
  }

  /** Helper to update a characteristic on an optional service if it exists */
  private updateOptionalCharacteristic(
    subtype: string,
    characteristic: WithUUID<new () => Characteristic>,
    value: CharacteristicValue,
  ): void {
    this.getOptionalService(subtype)?.updateCharacteristic(
      characteristic,
      value,
    );
  }

  updateCharacteristics(changedStates: Partial<FullBlueAirDeviceState>) {
    const C = this.platform.Characteristic;
    this.updateCapabilities();

    for (const key of Object.keys(changedStates)) {
      this.platform.log.debug(`[${this.device.name}] ${key} changed`);

      switch (key) {
        case "standby":
          this.handleStandbyChange();
          break;
        case "childlock":
          this.service.updateCharacteristic(
            C.LockPhysicalControls,
            this.getLockPhysicalControls(),
          );
          break;
        case "fanspeed":
          this.handleFanspeedChange();
          break;
        case "filterusage":
        case "wickusage":
          for (const { service, state } of this.filters) {
            service.updateCharacteristic(
              C.FilterChangeIndication,
              this.getFilterChangeIndication(state),
            );
            service.updateCharacteristic(
              C.FilterLifeLevel,
              this.getFilterLifeLevel(state),
            );
          }
          break;
        case "temperature":
          this.updateOptionalCharacteristic(
            "Temperature",
            C.CurrentTemperature,
            this.getCurrentTemperature(),
          );
          break;
        case "humidity":
          this.updateCurrentHumidity();
          this.updateHumidifierState();
          break;
        case "brightness":
          this.lastBrightness =
            this.device.state.brightness || this.lastBrightness;
          this.updateOptionalCharacteristic(
            "DisplayBrightness",
            C.On,
            this.getDisplayOn(),
          );
          this.updateOptionalCharacteristic(
            "DisplayBrightness",
            C.Brightness,
            this.getDisplayBrightness(),
          );
          break;
        case "nlbrightness":
          this.updateOptionalCharacteristic(
            "NightLight",
            C.On,
            this.getNightLightOn(),
          );
          this.updateOptionalCharacteristic(
            "NightLight",
            C.Brightness,
            this.getNightLightBrightness(),
          );
          break;
        case "pm2_5":
        case "pm10":
        case "voc":
          this.handleAirQualityChange(key);
          break;
        case "germshield":
          this.updateOptionalCharacteristic(
            "GermShield",
            C.On,
            this.getGermShield(),
          );
          break;
        case "nightmode":
          // Night mode is the 25% fan speed and turns the display off
          this.handleFanspeedChange();
          this.updateOptionalCharacteristic(
            "DisplayBrightness",
            C.On,
            this.getDisplayOn(),
          );
          break;
        case "automode":
          this.handleAutomodeChange();
          break;
        case "wshortage":
        case "wlevel":
          this.humidifierService?.updateCharacteristic(
            C.WaterLevel,
            this.getWaterLevel(),
          );
          this.updateHumidifierState();
          break;
        default:
          // The name of the target humidity state differs between devices
          if (key === this.findHumidityTargetAttribute()) {
            this.humidifierService?.updateCharacteristic(
              C.RelativeHumidityHumidifierThreshold,
              this.getTargetRelativeHumidity(),
            );
            this.updateHumidifierState();
          }
          break;
      }
    }
  }

  private handleStandbyChange(): void {
    const C = this.platform.Characteristic;
    this.service.updateCharacteristic(C.Active, this.getActive());

    if (this.deviceType === "air-purifier") {
      this.service.updateCharacteristic(
        C.CurrentAirPurifierState,
        this.getCurrentAirPurifierState(),
      );
      this.service.updateCharacteristic(
        C.TargetAirPurifierState,
        this.getTargetAirPurifierState(),
      );
    } else {
      this.service.updateCharacteristic(
        C.CurrentHumidifierDehumidifierState,
        this.getCurrentHumidifierState(),
      );
      this.service.updateCharacteristic(
        C.TargetHumidifierDehumidifierState,
        this.getTargetHumidifierState(),
      );
      this.service.updateCharacteristic(
        C.RelativeHumidityHumidifierThreshold,
        this.getTargetRelativeHumidity(),
      );
      this.fanService?.updateCharacteristic(C.Active, this.getActive());
      this.fanService?.updateCharacteristic(
        C.RotationSpeed,
        this.getRotationSpeed(),
      );
    }
    this.service.updateCharacteristic(C.RotationSpeed, this.getRotationSpeed());
    this.updateOptionalCharacteristic(
      "DisplayBrightness",
      C.On,
      this.getDisplayOn(),
    );
    this.updateOptionalCharacteristic("GermShield", C.On, this.getGermShield());
    this.updateOptionalCharacteristic("NightMode", C.On, this.getNightMode());
    this.updateHumidifierState();
    this.maybeAutoAdjustFanSpeed();
  }

  private handleAutomodeChange(): void {
    const C = this.platform.Characteristic;
    if (this.deviceType === "air-purifier") {
      this.service.updateCharacteristic(
        C.TargetAirPurifierState,
        this.getTargetAirPurifierState(),
      );
    }
    this.updateHumidifierState();
  }

  private updateHumidifierState(): void {
    const C = this.platform.Characteristic;
    this.humidifierService?.updateCharacteristic(
      C.CurrentHumidifierDehumidifierState,
      this.getCurrentHumidifierState(),
    );
  }

  private handleFanspeedChange(): void {
    const C = this.platform.Characteristic;
    this.service.updateCharacteristic(C.RotationSpeed, this.getRotationSpeed());
    this.fanService?.updateCharacteristic(
      C.RotationSpeed,
      this.getRotationSpeed(),
    );
    if (this.deviceType === "air-purifier") {
      this.service.updateCharacteristic(
        C.CurrentAirPurifierState,
        this.getCurrentAirPurifierState(),
      );
    } else {
      this.service.updateCharacteristic(
        C.CurrentHumidifierDehumidifierState,
        this.getCurrentHumidifierState(),
      );
      // Update target state dropdown (Auto/Manual/Sleep) based on fanspeed
      this.service.updateCharacteristic(
        C.TargetHumidifierDehumidifierState,
        this.getTargetHumidifierState(),
      );
    }
  }

  private handleAirQualityChange(sensor: string): void {
    const C = this.platform.Characteristic;
    const aqService = this.getOptionalService("AirQuality");
    if (!aqService) {
      return;
    }

    const density = this.getDensities().find(([reading]) => reading === sensor);
    if (density) {
      aqService.updateCharacteristic(density[1], this.getDensity(sensor));
    }
    aqService.updateCharacteristic(C.AirQuality, this.getAirQuality());
  }

  // Common getters/setters

  getActive(): CharacteristicValue {
    return this.device.state.standby === false
      ? this.platform.Characteristic.Active.ACTIVE
      : this.platform.Characteristic.Active.INACTIVE;
  }

  async setActive(value: CharacteristicValue) {
    const isActive = value === this.platform.Characteristic.Active.ACTIVE;
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setActive: ${isActive ? "ON" : "OFF"}`,
    );
    if (!isActive) {
      // A fan speed change that is still waiting would turn the device on again
      this.fanSpeedDebouncer.cancel();
    }
    // Always send "off", even if the device looked off at the last update,
    // because it may have been switched on at the device since then
    await this.write("standby", !isActive, !isActive);
  }

  /** Change a device state, and tell HomeKit if the device did not get it. */
  private async write(
    attribute: string,
    value: number | boolean,
    force = false,
  ): Promise<void> {
    if (!(await this.device.setState(attribute, value, force))) {
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }

  getCurrentTemperature(): CharacteristicValue {
    return this.device.sensorData.temperature || 0;
  }

  // Display brightness (main LED display)
  getDisplayOn(): CharacteristicValue {
    return (
      this.device.state.brightness !== undefined &&
      this.device.state.brightness > 0 &&
      this.device.state.nightmode !== true
    );
  }

  async setDisplayOn(value: CharacteristicValue) {
    const turnOn = value as boolean;
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setDisplayOn: ${turnOn ? "ON" : "OFF"}`,
    );

    // Save current brightness before turning off, restore when turning on
    if (!turnOn && this.device.state.brightness) {
      this.lastBrightness = this.device.state.brightness;
    }
    const brightness = turnOn ? this.lastBrightness || 100 : 0;
    await this.write("brightness", brightness);
  }

  getDisplayBrightness(): CharacteristicValue {
    return this.device.state.brightness || 0;
  }

  async setDisplayBrightness(value: CharacteristicValue) {
    const brightness = value as number;
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setDisplayBrightness: ${brightness}%`,
    );
    // Update lastBrightness when user sets a non-zero value
    if (brightness > 0) {
      this.lastBrightness = brightness;
    }
    await this.write("brightness", brightness);
  }

  // Night light uses imported NL_LEVELS and helper functions from constants.ts

  getNightLightOn(): CharacteristicValue {
    return (
      this.device.state.nlbrightness !== undefined &&
      this.device.state.nlbrightness > 0
    );
  }

  async setNightLightOn(value: CharacteristicValue) {
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setNightLightOn: ${value ? "ON" : "OFF"}`,
    );
    if (!value) {
      // A brightness change that is still waiting would turn the light on again
      this.nlBrightnessDebouncer.cancel();
      await this.write("nlbrightness", NL_LEVELS.OFF);
    } else if (!this.getNightLightOn()) {
      // HomeKit also sends "on" with each brightness change, so keep the level
      await this.write("nlbrightness", NL_LEVELS.NORMAL);
    }
  }

  getNightLightBrightness(): CharacteristicValue {
    return nlDeviceToHomeKit(this.device.state.nlbrightness || 0);
  }

  async setNightLightBrightness(value: CharacteristicValue) {
    const hkValue = value as number;
    const deviceValue = nlHomeKitToDevice(hkValue);
    this.nlBrightnessDebouncer.call(deviceValue);
  }

  /** Debounced execution for night light brightness */
  private async executeNlBrightnessChange(deviceValue: number): Promise<void> {
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setNightLightBrightness: ${nlDeviceToName(deviceValue)} (${deviceValue})`,
    );
    if (!(await this.device.setState("nlbrightness", deviceValue))) {
      // Show the level the light still has
      this.updateCharacteristics({
        nlbrightness: this.device.state.nlbrightness,
      });
    }
  }

  getNightMode(): CharacteristicValue {
    return this.device.state.nightmode === true;
  }

  // Air Purifier specific

  private isAutoMode(): boolean {
    return this.device.state.automode === true;
  }

  getCurrentAirPurifierState(): CharacteristicValue {
    if (this.device.state.standby === false) {
      return this.isAutoMode() && this.device.state.fanspeed === 0
        ? this.platform.Characteristic.CurrentAirPurifierState.IDLE
        : this.platform.Characteristic.CurrentAirPurifierState.PURIFYING_AIR;
    }

    return this.platform.Characteristic.CurrentAirPurifierState.INACTIVE;
  }

  getTargetAirPurifierState(): CharacteristicValue {
    return this.isAutoMode()
      ? this.platform.Characteristic.TargetAirPurifierState.AUTO
      : this.platform.Characteristic.TargetAirPurifierState.MANUAL;
  }

  async setTargetAirPurifierState(value: CharacteristicValue) {
    const isAuto =
      value === this.platform.Characteristic.TargetAirPurifierState.AUTO;
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setTargetAirPurifierState: ${isAuto ? "AUTO" : "MANUAL"}`,
    );
    await this.write("automode", isAuto);
  }

  getLockPhysicalControls(): CharacteristicValue {
    return this.device.state.childlock
      ? this.platform.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED
      : this.platform.Characteristic.LockPhysicalControls.CONTROL_LOCK_DISABLED;
  }

  async setLockPhysicalControls(value: CharacteristicValue) {
    const isLocked =
      value ===
      this.platform.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED;
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setLockPhysicalControls: ${isLocked ? "LOCKED" : "UNLOCKED"}`,
    );
    await this.write("childlock", isLocked);
  }

  // Fan speed uses discrete HomeKit values (0, 25, 50, 75, 100) to prevent slider jumping
  // 0% = Off, 25% = Sleep/Night, 50% = Low, 75% = Medium, 100% = High

  getRotationSpeed(): CharacteristicValue {
    const isStandby = this.device.state.standby !== false;
    const isNightMode = this.device.state.nightmode === true;
    const deviceSpeed = this.device.state.fanspeed ?? 0;
    return fanSpeedDeviceToHomeKit(deviceSpeed, isNightMode, isStandby);
  }

  async setRotationSpeed(value: CharacteristicValue) {
    const hkSpeed = value as number;
    const fanState = fanSpeedHomeKitToDevice(hkSpeed);
    this.fanSpeedDebouncer.call({ ...fanState, hkSpeed });
  }

  /** Debounced execution for fan speed changes */
  private async executeFanSpeedChange(params: {
    speed: number;
    isNightMode: boolean;
    isStandby: boolean;
    hkSpeed: number;
  }): Promise<void> {
    const { speed, isNightMode, isStandby, hkSpeed } = params;

    try {
      if (isStandby) {
        // 0% = Turn device off
        this.platform.log.info(
          `[${this.device.name}] HomeKit → setFanSpeed: ${hkSpeed}% → Standby`,
        );
        await this.device.setState("standby", true);
      } else if (isNightMode && this.capabilities.hasNightMode) {
        // 25% = Sleep/Night mode
        this.platform.log.info(
          `[${this.device.name}] HomeKit → setFanSpeed: ${hkSpeed}% → Night Mode`,
        );
        this.humidityAutoControlEnabled = false;
        await this.device.setState("standby", false);
        if (this.capabilities.hasAutoMode) {
          await this.device.setState("automode", false);
        }
        await this.device.setState("nightmode", true);
        // Set target humidity to current humidity when leaving auto mode
        await this.syncTargetHumidityToCurrent();
      } else {
        // 50%, 75%, 100% = Manual fan speeds
        this.platform.log.info(
          `[${this.device.name}] HomeKit → setFanSpeed: ${hkSpeed}% → speed ${speed}`,
        );
        this.humidityAutoControlEnabled = false;
        this.lastManualOverride = Date.now();
        await this.device.setState("standby", false);
        if (this.capabilities.hasNightMode) {
          await this.device.setState("nightmode", false);
        }
        if (this.capabilities.hasAutoMode) {
          await this.device.setState("automode", false);
        }
        await this.device.setState("fanspeed", speed);
        // Set target humidity to current humidity when leaving auto mode
        await this.syncTargetHumidityToCurrent();
      }
    } catch (error) {
      this.platform.log.error(
        `[${this.device.name}] Failed to set fan speed: ${error}`,
      );
    }
  }

  getFilterChangeIndication(state: string): CharacteristicValue {
    return this.device.state[state] !== undefined &&
      this.getFilterLifeLevel(state) <= this.configDev.filterChangeLevel
      ? this.platform.Characteristic.FilterChangeIndication.CHANGE_FILTER
      : this.platform.Characteristic.FilterChangeIndication.FILTER_OK;
  }

  getFilterLifeLevel(state: string): number {
    const usage = Number(this.device.state[state] ?? 0);
    return Math.max(0, Math.min(100, 100 - usage));
  }

  /** HomeKit accepts densities from 0 to 1000 only. */
  private getDensity(reading: string): number {
    const value = Number(this.device.sensorData[reading] ?? 0);
    return Math.max(0, Math.min(1000, value));
  }

  getAirQuality(): CharacteristicValue {
    const aqi = this.device.sensorData.aqi;
    if (aqi === undefined) {
      return this.platform.Characteristic.AirQuality.UNKNOWN;
    }

    const C = this.platform.Characteristic.AirQuality;
    if (aqi <= AQI_THRESHOLDS.EXCELLENT) {
      return C.EXCELLENT;
    }
    if (aqi <= AQI_THRESHOLDS.GOOD) {
      return C.GOOD;
    }
    if (aqi <= AQI_THRESHOLDS.FAIR) {
      return C.FAIR;
    }
    if (aqi <= AQI_THRESHOLDS.INFERIOR) {
      return C.INFERIOR;
    }
    return C.POOR;
  }

  getGermShield(): CharacteristicValue {
    return this.device.state.germshield === true;
  }

  async setGermShield(value: CharacteristicValue) {
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setGermShield: ${value ? "ON" : "OFF"}`,
    );
    await this.write("germshield", value as boolean);
  }

  // Humidifier specific
  private findHumidityTargetAttribute(): string | null {
    // First, check for a manual override from config
    if (this.configDev.targetHumidityAttribute) {
      const key = this.configDev.targetHumidityAttribute;
      const v = (this.device.state as Record<string, unknown>)[key];
      if (typeof v === "number") {
        return key;
      }
    }

    const keys = Object.keys(this.device.state || {});
    const patterns = [
      /^autorh$/i, // BlueAir humidifier uses "autorh"
      /target\s*hum/i,
      /hum\s*target/i,
      /humidity\s*target/i,
      /target\s*humidity/i,
      /hum(i)?d(ity)?\s*set(point)?/i,
      /set\s*hum/i,
    ];

    for (const k of keys) {
      for (const p of patterns) {
        if (p.test(k)) {
          const v = this.device.state[k];
          if (typeof v === "number") {
            return k;
          }
        }
      }
    }
    return null;
  }

  private updateCurrentHumidity(): void {
    const C = this.platform.Characteristic;
    const tile = this.getOptionalService("Humidity");
    for (const service of [this.service, this.humidifierService, tile]) {
      if (service?.testCharacteristic(C.CurrentRelativeHumidity)) {
        service.updateCharacteristic(
          C.CurrentRelativeHumidity,
          this.getCurrentRelativeHumidity(),
        );
      }
    }
    tile?.updateCharacteristic(
      C.StatusActive,
      this.device.humidity !== undefined,
    );
  }

  /**
   * The current humidity, or the last one while a reading is missing. Without a
   * number here, the Home app shows "No Response" for the whole accessory.
   */
  getCurrentRelativeHumidity(): number {
    const { humidity } = this.device;
    if (validHumidity(humidity)) {
      this.lastHumidity = humidity;
    }
    return this.lastHumidity;
  }

  /**
   * Sync target humidity to current humidity when switching to manual mode.
   * This provides a sensible starting point for manual control.
   */
  private async syncTargetHumidityToCurrent(): Promise<void> {
    // Only applies to humidifiers
    if (this.deviceType !== "humidifier") {
      return;
    }

    const currentHumidity = this.device.humidity;
    if (currentHumidity === undefined) {
      this.platform.log.debug(
        `[${this.device.name}] Cannot sync humidity: no current humidity data`,
      );
      return;
    }

    const clampedHumidity = Math.max(
      HUMIDITY_MIN,
      Math.min(HUMIDITY_MAX, Math.round(currentHumidity)),
    );
    const attr = this.findHumidityTargetAttribute();

    if (attr) {
      this.platform.log.info(
        `[${this.device.name}] Syncing target humidity to current: ${clampedHumidity}%`,
      );
      await this.device.setState(attr, clampedHumidity);

      // Update HomeKit to reflect the new target immediately
      this.service.updateCharacteristic(
        this.platform.Characteristic.RelativeHumidityHumidifierThreshold,
        clampedHumidity,
      );
    } else {
      // No device attribute, update local config and HomeKit
      this.platform.log.debug(
        `[${this.device.name}] No humidity target attribute, updating locally to ${clampedHumidity}%`,
      );
      this.configDev.targetHumidity = clampedHumidity;
      this.service.updateCharacteristic(
        this.platform.Characteristic.RelativeHumidityHumidifierThreshold,
        clampedHumidity,
      );
    }
  }

  getTargetRelativeHumidity(): number {
    const attr = this.findHumidityTargetAttribute();
    if (attr && typeof this.device.state[attr] === "number") {
      const v = this.device.state[attr] as number;
      return Math.max(HUMIDITY_MIN, Math.min(HUMIDITY_MAX, v));
    }
    const fallback =
      this.configDev.targetHumidity ??
      this.configDev.defaultTargetHumidity ??
      60;
    return Math.max(HUMIDITY_MIN, Math.min(HUMIDITY_MAX, fallback));
  }

  async setTargetRelativeHumidity(value: CharacteristicValue) {
    const desired = Math.max(
      HUMIDITY_MIN,
      Math.min(HUMIDITY_MAX, value as number),
    );
    this.humidityDebouncer.call(desired);
  }

  /** Debounced execution for target humidity changes */
  private async executeHumidityChange(valueToSet: number): Promise<void> {
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setTargetHumidity: ${valueToSet}% - enabling auto mode`,
    );
    const attr = this.findHumidityTargetAttribute();
    if (attr) {
      if (!(await this.device.setState(attr, valueToSet))) {
        this.showTargetHumidity();
        return;
      }
      await this.device.setState("automode", true);
      this.humidityAutoControlEnabled = true;
      return;
    }
    // Fallback: store locally if device does not expose a writable target
    if (!this.loggedNoWritableTargetHumidity) {
      this.platform.log.info(
        `[${this.device.name}] Device did not expose a writable target humidity attribute; storing locally.`,
      );
      this.loggedNoWritableTargetHumidity = true;
    }
    this.configDev.targetHumidity = valueToSet;
    await this.device.setState("automode", true);
    this.humidityAutoControlEnabled = true;
  }

  /** Show the target the device still has, after a change that failed. */
  private showTargetHumidity() {
    this.humidifierService?.updateCharacteristic(
      this.platform.Characteristic.RelativeHumidityHumidifierThreshold,
      this.getTargetRelativeHumidity(),
    );
  }

  private maybeAutoAdjustFanSpeed() {
    if (this.deviceType !== "humidifier") {
      return;
    }
    if (!this.humidityAutoControlEnabled) {
      return;
    }
    if (this.device.state.standby) {
      return;
    }
    if (this.device.state.nightmode) {
      return;
    }
    if (this.device.state.automode === false) {
      return;
    }

    const now = Date.now();
    if (now - this.lastAutoAdjust < 60000) {
      return;
    } // adjust at most once per minute
    if (now - this.lastManualOverride < 60000) {
      return;
    } // respect recent manual change

    const current = this.device.humidity ?? 0;
    const target = this.getTargetRelativeHumidity() as number;
    if (current === 0) {
      return;
    } // no data

    const diff = target - current; // positive -> need more humidity
    const speed = (this.device.state.fanspeed ?? 0) as number;

    // Find current speed index in valid levels
    const speedIndex = FAN_SPEED_LEVELS.findIndex(
      (lvl, i, arr) => speed <= lvl || i === arr.length - 1,
    );

    let newSpeedIndex = speedIndex;
    // Use hysteresis thresholds to avoid oscillation
    // Step up/down one level at a time based on humidity difference
    if (diff > 2) {
      // Need more humidity - increase fan speed one level
      newSpeedIndex = Math.min(FAN_SPEED_LEVELS.length - 1, speedIndex + 1);
    } else if (diff < -4) {
      // Too humid - decrease fan speed one level
      newSpeedIndex = Math.max(0, speedIndex - 1);
    }

    const newSpeed = FAN_SPEED_LEVELS[newSpeedIndex];
    if (newSpeed !== speed) {
      this.platform.log.debug(
        `[${this.device.name}] Auto-adjust fan: humidity ${current}% target ${target}% -> speed ${speed} -> ${newSpeed}`,
      );
      this.lastAutoAdjust = now;
      void this.device.setState("fanspeed", newSpeed);
    }
  }

  getCurrentHumidifierState(): CharacteristicValue {
    const C = this.platform.Characteristic;
    const { state, humidity } = this.device;
    const { INACTIVE, IDLE, HUMIDIFYING } =
      C.CurrentHumidifierDehumidifierState;
    if (this.getActive() !== C.Active.ACTIVE) {
      return INACTIVE;
    }
    // Outside auto mode, a humidifier runs whatever the target is
    const isTargetReached =
      humidity !== undefined && humidity >= this.getTargetRelativeHumidity();
    const isIdle =
      this.getWaterLevel() === 0 ||
      (this.isAutoMode() && (isTargetReached || state.fanspeed === 0));
    return isIdle ? IDLE : HUMIDIFYING;
  }

  getTargetHumidifierState(): CharacteristicValue {
    // Always return HUMIDIFIER - dropdown is locked to single value
    // Night mode is controlled via fan speed slider (low speed = night mode)
    return this.platform.Characteristic.TargetHumidifierDehumidifierState
      .HUMIDIFIER;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async setTargetHumidifierState(_value: CharacteristicValue) {
    // No-op - mode is locked to HUMIDIFIER
    // Auto/manual/night mode is controlled automatically via humidity and fan speed sliders
  }

  getWaterLevel(): CharacteristicValue {
    const { wlevel, wshortage } = this.device.state;
    if (wshortage === true) {
      return 0;
    }
    return typeof wlevel === "number"
      ? Math.max(0, Math.min(100, wlevel))
      : 100;
  }
}
