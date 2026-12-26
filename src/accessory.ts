import { FullBlueAirDeviceState, validHumidity } from "./api/BlueAirAwsApi";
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
  FAN_SPEED_HOMEKIT_STEP,
  HUMIDIFIER_FAN_STEP,
  HUMIDIFIER_FAN_SPEEDS,
  HUMIDIFIER_NIGHT_SPEED,
  NL_LEVELS,
  NL_HOMEKIT_STEP,
  DEBOUNCE_DELAY_MS,
  AQI_THRESHOLDS,
  getNightFanSpeeds,
  nlDeviceToHomeKit,
  nlHomeKitToDevice,
  nlDeviceToName,
} from "./constants";
import { BlueAirDevice } from "./device";
import { ModeControls, StateWrite, getModeControls } from "./modes";
import type { BlueAirPlatform } from "./platform";
import type { TileAccessories, TileKind } from "./tiles";

// Re-export BlueAirDevice for backward compatibility
export { BlueAirDevice } from "./device";

type DeviceType = "humidifier" | "air-purifier";

// After night mode the device sets its own fan speed, over one sent too soon
const NIGHT_MODE_EXIT_DELAY = 2000;

type Preset = "NightMode" | "DermaSense";
type Mode = Preset | "Auto" | "Manual";
const isPreset = (mode: Mode): boolean =>
  mode === "NightMode" || mode === "DermaSense";

export class BlueAirAccessory {
  private service!: Service;
  private fanService?: Service;
  private humidifierService?: Service;
  private autoTile?: Service;
  private nightModeTile?: Service;
  private dermaSenseTile?: Service;
  private wickDryTile?: Service;
  private waterTankTile?: Service;
  private readonly filters: { service: Service; state: string }[] = [];
  private readonly optionalServices = new Map<string, Service>();
  private deviceType: DeviceType;
  private readonly fanStep: number;
  private readonly modes: ModeControls;
  private loggedNoWritableTargetHumidity = false;

  // Track last brightness for LED on/off toggle
  private lastBrightness: number;
  private lastHumidity: number;

  // Debouncers for HomeKit slider interactions
  private fanSpeedDebouncer: Debouncer<number>;
  // Fan speed changes run one after the other, and only the latest one counts
  private fanSpeedRun = 0;
  private fanSpeedChange = Promise.resolve();
  // Shown until the device has it, or the slider jumps back on the way
  private requestedSpeed?: number;
  // The mode that a change on its way to the device switches to
  private requestedMode?: { mode: Mode };
  private lastModeChange: Promise<void> = Promise.resolve();
  private nightModeLeftAt = 0;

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
    protected readonly tiles: TileAccessories = {},
  ) {
    this.deviceType = deviceType;
    this.fanStep =
      deviceType === "humidifier"
        ? HUMIDIFIER_FAN_STEP
        : FAN_SPEED_HOMEKIT_STEP;
    this.modes = getModeControls(this.device.state);

    // Initialize last brightness from device state
    this.lastBrightness = this.device.state.brightness || 0;
    this.keepLightLevel();

    // The cache keeps the last reading over a restart
    const { CurrentRelativeHumidity } = this.platform.Characteristic;
    const cachedHumidity = this.accessory.services
      .filter((service) => service.testCharacteristic(CurrentRelativeHumidity))
      .map((s) => s.getCharacteristic(CurrentRelativeHumidity).value);
    this.lastHumidity = Number(cachedHumidity.find(Boolean) ?? 0);

    // Initialize debouncers
    this.fanSpeedDebouncer = new Debouncer(DEBOUNCE_DELAY_MS, (value) => {
      const run = ++this.fanSpeedRun;
      this.requestedSpeed = value;
      this.fanSpeedChange = this.fanSpeedChange.then(() =>
        this.executeFanSpeedChange(value, run),
      );
      return this.fanSpeedChange;
    });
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
    if (this.modes.humidifier) {
      this.setupComboHumidifierService();
    }
    this.setupOptionalServices();
    this.setupTiles();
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
      .setProps({ minValue: 0, maxValue: 100, minStep: this.fanStep })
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
    // the cache. Combo devices handle theirs in setupComboHumidifierService.
    if (!this.modes.humidifier) {
      this.removeCachedService(this.platform.Service.HumidifierDehumidifier);
      this.removeCachedService(this.platform.Service.Fanv2);
    }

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

    const { TargetAirPurifierState } = this.platform.Characteristic;
    if (this.modes.hasNoAuto) {
      // The cache can hold auto from an older version
      this.service
        .getCharacteristic(TargetAirPurifierState)
        .updateValue(TargetAirPurifierState.MANUAL)
        .setProps({ validValues: [TargetAirPurifierState.MANUAL] });
    }
    this.service
      .getCharacteristic(TargetAirPurifierState)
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

  /** Setup the humidifier of a combo device, which is a tile of its own. */
  private setupComboHumidifierService() {
    const C = this.platform.Characteristic;
    const S = this.platform.Service;

    // Version 1.2.22 had the humidifier inside the purifier, and a device can
    // also be in the cache as a humidifier only
    this.removeCachedService(S.HumidifierDehumidifier);
    this.removeCachedService(S.Fanv2);
    const cachedWick = this.accessory.getServiceById(
      S.FilterMaintenance,
      "Wick",
    );
    if (cachedWick) {
      this.accessory.removeService(cachedWick);
    }

    const tile = this.tiles.Humidifier;
    const service = this.setupTile("Humidifier", S.HumidifierDehumidifier);
    if (!tile || !service) {
      return;
    }
    service
      .getCharacteristic(C.Active)
      .onGet(this.getComboHumidifierActive.bind(this))
      .onSet(this.setComboHumidifierActive.bind(this));

    this.setupHumidifierCharacteristics(service);

    if ("wickusage" in this.device.state) {
      const wick =
        tile.getService(S.FilterMaintenance) ||
        tile.addService(S.FilterMaintenance);
      this.setupFilter(wick, "wickusage");
      service.addLinkedService(wick);
    }
  }

  /**
   * Setup characteristics common to humidifiers and combo devices
   */
  private setupHumidifierCharacteristics(service: Service) {
    this.humidifierService = service;

    service
      .getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
      .onGet(this.getCurrentRelativeHumidity.bind(this));

    // RelativeHumidityHumidifierThreshold for target humidity. The range stays
    // 0-100, because HAP refuses a value outside it with an error. The slider
    // goes back to the nearest value that the device can have.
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

    // Lock to HUMIDIFIER mode only. With Auto, the Home app shows an empty menu
    // and no target slider for a device that cannot dehumidify.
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
      .setProps({ minValue: 0, maxValue: 100, minStep: this.fanStep })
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
    serviceConstructor:
      | typeof Service.Fanv2
      | typeof Service.Lightbulb
      | typeof Service.ContactSensor
      | typeof Service.HumidifierDehumidifier,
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

    // Humidifiers have the display and the night light as their own tiles, and
    // combo devices the mood light
    const isHumidifier = this.deviceType === "humidifier";

    // Display brightness - only if device has brightness capability
    this.setupOptionalService(
      S.Lightbulb,
      "DisplayBrightness",
      "Display Brightness",
      !isHumidifier &&
        this.capabilities.hasBrightness &&
        this.configDev.led !== false,
      (svc, isNew) => {
        nameNew(svc, isNew, "Display");
        this.setupDisplay(svc);
      },
    );

    // Night light brightness - only if device has nlbrightness capability
    this.setupOptionalService(
      S.Lightbulb,
      "NightLight",
      "Night Light",
      !isHumidifier &&
        !this.modes.humidifier &&
        this.capabilities.hasNightLight &&
        this.configDev.nightLight !== false,
      (svc, isNew) => {
        nameNew(svc, isNew, "Night Light");
        this.setupNightLight(svc);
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

    // Remove the night mode switch of combo devices, which have a tile now
    this.setupOptionalService(
      S.Switch,
      "NightMode",
      "Night Mode",
      false,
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

  private setupDisplay(service: Service) {
    const C = this.platform.Characteristic;
    service
      .getCharacteristic(C.On)
      .onGet(this.getDisplayOn.bind(this))
      .onSet(this.setDisplayOn.bind(this));
    service
      .getCharacteristic(C.Brightness)
      .onGet(this.getDisplayBrightness.bind(this))
      .onSet(this.setDisplayBrightness.bind(this));
  }

  private setupNightLight(service: Service) {
    const C = this.platform.Characteristic;
    service
      .getCharacteristic(C.On)
      .onGet(this.getNightLightOn.bind(this))
      .onSet(this.setNightLightOn.bind(this));
    service
      .getCharacteristic(C.Brightness)
      .setProps({
        minValue: 0,
        maxValue: 100,
        minStep: this.modes.light.hasPercent ? 1 : NL_HOMEKIT_STEP,
      })
      .onGet(this.getNightLightBrightness.bind(this))
      .onSet(this.setNightLightBrightness.bind(this));
  }

  /** Set up the controls that are accessories of their own. */
  private setupTiles() {
    const C = this.platform.Characteristic;
    const S = this.platform.Service;

    // A fan without a speed is a plain on/off tile. Home lists fans beside the
    // humidifier, and switches in a group far below it.
    this.autoTile = this.setupTile("Auto", S.Fanv2);
    this.autoTile
      ?.getCharacteristic(C.Active)
      .onGet(this.getAutoActive.bind(this))
      .onSet(this.setAutoActive.bind(this));

    this.nightModeTile = this.setupTile("NightMode", S.Fanv2);
    this.nightModeTile
      ?.getCharacteristic(C.Active)
      .onGet(this.getNightModeActive.bind(this))
      .onSet(this.setNightModeActive.bind(this));

    this.dermaSenseTile = this.setupTile("DermaSense", S.Fanv2);
    this.dermaSenseTile
      ?.getCharacteristic(C.Active)
      .onGet(this.getDermaSenseActive.bind(this))
      .onSet(this.setDermaSenseActive.bind(this));

    this.wickDryTile = this.setupTile("WickDry", S.Fanv2);
    this.wickDryTile
      ?.getCharacteristic(C.Active)
      .onGet(this.getWickDryActive.bind(this))
      .onSet(this.setWickDryActive.bind(this));

    this.waterTankTile = this.setupTile("WaterTank", S.ContactSensor);
    this.waterTankTile
      ?.getCharacteristic(C.ContactSensorState)
      .onGet(this.getWaterTankState.bind(this));

    // The lights are updated like the ones inside a purifier's accessory
    const nightLight =
      this.setupTile("NightLight", S.Lightbulb) ??
      this.setupTile("MoodLight", S.Lightbulb);
    if (nightLight) {
      this.setupNightLight(nightLight);
      this.optionalServices.set("NightLight", nightLight);
    }
    const display = this.setupTile("Display", S.Lightbulb);
    if (display) {
      this.setupDisplay(display);
      this.optionalServices.set("DisplayBrightness", display);
    }
  }

  private setupTile(
    kind: TileKind,
    serviceConstructor:
      | typeof Service.Fanv2
      | typeof Service.Lightbulb
      | typeof Service.ContactSensor
      | typeof Service.HumidifierDehumidifier,
  ): Service | undefined {
    const tile = this.tiles[kind];
    if (!tile) {
      return undefined;
    }
    const C = this.platform.Characteristic;
    tile
      .getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(C.Name, tile.displayName)
      .setCharacteristic(C.Manufacturer, "BlueAir")
      .setCharacteristic(C.Model, this.configDev.model || "BlueAir Humidifier")
      .setCharacteristic(
        C.SerialNumber,
        `${this.configDev.serialNumber || this.device.id}-${kind}`,
      );
    const service =
      tile.getService(serviceConstructor) ??
      tile.addService(serviceConstructor, tile.displayName);
    return service.setCharacteristic(C.Name, tile.displayName);
  }

  private updateTiles(): void {
    if (!isPreset(this.getMode())) {
      delete this.accessory.context.resumeAuto;
    }
    const { Active } = this.platform.Characteristic;
    this.autoTile?.updateCharacteristic(Active, this.getAutoActive());
    this.nightModeTile?.updateCharacteristic(Active, this.getNightModeActive());
    this.dermaSenseTile?.updateCharacteristic(
      Active,
      this.getDermaSenseActive(),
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
        case "fsp0":
        case "heatfs":
        case "coolfs":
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
        case "nlstepless":
          this.keepLightLevel();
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
          // Night mode changes the fan slider and turns the display off
          this.handleFanspeedChange();
          this.updateTiles();
          this.updateOptionalCharacteristic(
            "DisplayBrightness",
            C.On,
            this.getDisplayOn(),
          );
          break;
        case "automode":
        case "apsubmode":
        case "heatsubmode":
        case "coolsubmode":
        case "mode":
        case "hummode":
        case "mainmode":
        case "humsubmode":
          this.handleModeChange();
          break;
        case "wickdrys":
          this.wickDryTile?.updateCharacteristic(
            C.Active,
            this.getWickDryActive(),
          );
          break;
        case "wshortage":
        case "wlevel":
          this.humidifierService?.updateCharacteristic(
            C.WaterLevel,
            this.getWaterLevel(),
          );
          this.waterTankTile?.updateCharacteristic(
            C.ContactSensorState,
            this.getWaterTankState(),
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
    this.updateTiles();
    this.updateHumidifierState();
  }

  private handleModeChange(): void {
    const C = this.platform.Characteristic;
    if (this.deviceType === "air-purifier") {
      this.service.updateCharacteristic(
        C.TargetAirPurifierState,
        this.getTargetAirPurifierState(),
      );
    }
    this.handleFanspeedChange();
    this.updateTiles();
    this.updateHumidifierState();
  }

  private updateHumidifierState(): void {
    const C = this.platform.Characteristic;
    if (this.modes.humidifier) {
      this.humidifierService?.updateCharacteristic(
        C.Active,
        this.getComboHumidifierActive(),
      );
    }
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
      this.cancelFanSpeedChange();
      // So does a change of mode from the same scene, so "off" goes last
      await this.lastModeChange;
    }
    // Always send "off", even if the device looked off at the last update,
    // because it may have been switched on at the device since then
    await this.write("standby", !isActive, !isActive);
  }

  private cancelFanSpeedChange() {
    this.fanSpeedDebouncer.cancel();
    this.fanSpeedRun++;
    this.requestedSpeed = undefined;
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

  /** A level that is still waiting counts as set. */
  private getNightLightLevel(): number {
    const level = this.device.state[this.modes.light.attribute];
    return this.nlBrightnessDebouncer.pending ?? Number(level ?? 0);
  }

  /** The level to turn the light on at, also after a restart. */
  private keepLightLevel(): void {
    const level = Number(this.device.state[this.modes.light.attribute]);
    if (level > 0) {
      this.accessory.context.lightLevel = level;
    }
  }

  getNightLightOn(): CharacteristicValue {
    return this.getNightLightLevel() > 0;
  }

  async setNightLightOn(value: CharacteristicValue) {
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setNightLightOn: ${value ? "ON" : "OFF"}`,
    );
    if (!value) {
      // A brightness change that is still waiting would turn the light on again
      this.nlBrightnessDebouncer.cancel();
      await this.write(this.modes.light.attribute, NL_LEVELS.OFF);
    } else if (!this.getNightLightOn()) {
      // HomeKit also sends "on" with each brightness change. That level takes
      // the place of this one, so the light does not flash.
      this.nlBrightnessDebouncer.call(
        this.modes.light.hasPercent
          ? Number(this.accessory.context.lightLevel ?? 100)
          : NL_LEVELS.NORMAL,
      );
    }
  }

  getNightLightBrightness(): CharacteristicValue {
    const level = this.getNightLightLevel();
    return this.modes.light.hasPercent ? level : nlDeviceToHomeKit(level);
  }

  async setNightLightBrightness(value: CharacteristicValue) {
    const hkValue = value as number;
    const deviceValue = this.modes.light.hasPercent
      ? hkValue
      : nlHomeKitToDevice(hkValue);
    this.nlBrightnessDebouncer.call(deviceValue);
  }

  /** Debounced execution for night light brightness */
  private async executeNlBrightnessChange(deviceValue: number): Promise<void> {
    const level = this.modes.light.hasPercent
      ? `${deviceValue}%`
      : `${nlDeviceToName(deviceValue)} (${deviceValue})`;
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setNightLightBrightness: ${level}`,
    );
    const { attribute } = this.modes.light;
    await this.device.setState(attribute, deviceValue);
    // Show the level the light has now, which can differ from the slider
    this.updateCharacteristics({ [attribute]: this.device.state[attribute] });
  }

  // Auto, night mode and DermaSense tiles

  private toActive(isActive: boolean): CharacteristicValue {
    const { ACTIVE, INACTIVE } = this.platform.Characteristic.Active;
    return isActive ? ACTIVE : INACTIVE;
  }

  getAutoActive(): CharacteristicValue {
    return this.toActive(
      this.device.state.standby === false && this.isAutoMode(),
    );
  }

  async setAutoActive(value: CharacteristicValue) {
    const turnOn = value === this.platform.Characteristic.Active.ACTIVE;
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setAutoMode: ${turnOn ? "ON" : "OFF"}`,
    );
    if (turnOn) {
      this.cancelFanSpeedChange();
      await this.changeMode("Auto", () => [
        { attribute: "standby", value: false },
        ...this.switchToAuto(),
      ]);
    } else if (this.isRunningIn("Auto")) {
      await this.changeMode("Manual", () => [
        { attribute: "automode", value: false },
      ]);
    }
  }

  getNightModeActive(): CharacteristicValue {
    return this.toActive(
      this.device.state.standby === false &&
        this.modes.isNight(this.device.state),
    );
  }

  async setNightModeActive(value: CharacteristicValue) {
    await this.setPreset("NightMode", value, () =>
      this.modes.setNight(this.device.state),
    );
  }

  getDermaSenseActive(): CharacteristicValue {
    const { state } = this.device;
    return this.toActive(
      state.standby === false && this.modes.dermaSense?.isOn(state) === true,
    );
  }

  async setDermaSenseActive(value: CharacteristicValue) {
    await this.setPreset("DermaSense", value, () =>
      this.modes.dermaSense!.set(this.device.state),
    );
  }

  /** The device also dries its wick by itself, for example after it is off. */
  getWickDryActive(): CharacteristicValue {
    return this.toActive(this.device.state.wickdrys === true);
  }

  async setWickDryActive(value: CharacteristicValue) {
    const turnOn = value === this.platform.Characteristic.Active.ACTIVE;
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setWickDry: ${turnOn ? "ON" : "OFF"}`,
    );
    await this.write("wickdrys", turnOn);
  }

  /** The mode of the device, or the one that it is being switched to. */
  private getMode(): Mode {
    const { state } = this.device;
    if (this.requestedMode) {
      return this.requestedMode.mode;
    }
    if (this.modes.isNight(state)) {
      return "NightMode";
    }
    if (this.modes.dermaSense?.isOn(state)) {
      return "DermaSense";
    }
    return this.isAutoMode() ? "Auto" : "Manual";
  }

  /** False if the device is off, unless a change of mode is waking it. */
  private isRunningIn(mode: Mode): boolean {
    return (
      this.getMode() === mode &&
      (this.requestedMode !== undefined || this.device.state.standby === false)
    );
  }

  /**
   * Scenes send several modes at once, such as Auto on and Night Mode off. The
   * device answers slowly, so make one change at a time, and remember where it
   * is going in the meantime.
   */
  private async changeMode(
    mode: Mode,
    getWrites: () => StateWrite[],
  ): Promise<void> {
    const request = { mode };
    this.requestedMode = request;
    const change = this.lastModeChange.then(() =>
      this.applyWrites(getWrites()),
    );
    this.lastModeChange = change.catch(() => undefined);
    try {
      await change;
    } finally {
      if (this.requestedMode === request) {
        this.requestedMode = undefined;
        this.updateTiles();
      }
    }
  }

  /** Switch a preset on, or go back from it to the mode from before. */
  private async setPreset(
    preset: Preset,
    value: CharacteristicValue,
    getWrites: () => StateWrite[],
  ) {
    const turnOn = value === this.platform.Characteristic.Active.ACTIVE;
    this.platform.log.info(
      `[${this.device.name}] HomeKit → set${preset}: ${turnOn ? "ON" : "OFF"}`,
    );
    const { context } = this.accessory;
    if (turnOn) {
      this.cancelFanSpeedChange();
      const before = this.getMode();
      if (!isPreset(before)) {
        context.resumeAuto = before === "Auto";
      }
      await this.changeMode(preset, () => [
        { attribute: "standby", value: false },
        ...getWrites(),
      ]);
    } else if (
      this.isRunningIn(preset) &&
      // A fan speed from the same scene ends the preset by itself
      this.fanSpeedDebouncer.pending === undefined
    ) {
      this.cancelFanSpeedChange();
      if (this.modes.isNight(this.device.state)) {
        this.nightModeLeftAt = Date.now();
      }
      if (context.resumeAuto) {
        await this.changeMode("Auto", () => this.switchToAuto());
      } else {
        await this.changeMode("Manual", () =>
          this.modes.setManual(this.device.state),
        );
      }
    }
  }

  /** The changes for auto mode, which end night mode. */
  private switchToAuto(): StateWrite[] {
    const { state } = this.device;
    if (this.modes.isNight(state)) {
      this.nightModeLeftAt = Date.now();
    }
    return [
      ...("nightmode" in state
        ? [{ attribute: "nightmode", value: false }]
        : []),
      ...this.modes.setAuto(state),
    ];
  }

  // Combo purifier and humidifier specific

  /** Send the changes in order, stopping at the first one that fails. */
  private async applyWrites(writes: StateWrite[]): Promise<void> {
    for (const { attribute, value, force } of writes) {
      await this.write(attribute, value, force);
    }
  }

  getComboHumidifierActive(): CharacteristicValue {
    return this.device.state.standby === false &&
      this.modes.humidifier?.isOn(this.device.state)
      ? this.platform.Characteristic.Active.ACTIVE
      : this.platform.Characteristic.Active.INACTIVE;
  }

  async setComboHumidifierActive(value: CharacteristicValue) {
    const isActive = value === this.platform.Characteristic.Active.ACTIVE;
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setHumidifierActive: ${isActive ? "ON" : "OFF"}`,
    );
    // Turning the humidifier off leaves the purifier running
    await this.applyWrites([
      ...(isActive ? [{ attribute: "standby", value: false }] : []),
      ...this.modes.humidifier!.set(isActive),
    ]);
  }

  // Air Purifier specific

  private isAutoMode(): boolean {
    return this.modes.isAuto(this.device.state);
  }

  getCurrentAirPurifierState(): CharacteristicValue {
    if (this.device.state.standby === false) {
      return this.isAutoMode() && this.getFanSpeed() === 0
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
    if (isAuto) {
      this.cancelFanSpeedChange();
      await this.changeMode("Auto", () =>
        this.modes.setAuto(this.device.state),
      );
    } else if (this.getMode() === "Auto") {
      await this.changeMode("Manual", () =>
        this.modes.setManual(this.device.state),
      );
    } else {
      // Manual was chosen, so do not go back to auto after a preset
      this.accessory.context.resumeAuto = false;
    }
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

  private getFanSpeed(): number {
    const { state } = this.device;
    return Number(state[this.modes.fanSpeedAttribute(state)] ?? 0);
  }

  /** Night mode is the first step of the fan slider on most purifiers. */
  private get hasNightStep(): boolean {
    return this.deviceType !== "humidifier" && !this.modes.gears;
  }

  /** The device fan speed at each step of the slider. */
  private getFanSpeeds(): readonly number[] {
    if (this.deviceType === "humidifier") {
      return HUMIDIFIER_FAN_SPEEDS;
    }
    return this.modes.gears ?? getNightFanSpeeds(this.device.hardware);
  }

  getRotationSpeed(): CharacteristicValue {
    const { state } = this.device;
    const requested = this.fanSpeedDebouncer.pending ?? this.requestedSpeed;
    if (requested !== undefined) {
      return requested;
    }
    if (state.standby !== false) {
      return 0;
    }
    const isNight = this.modes.isNight(state);
    if (this.hasNightStep && isNight) {
      return this.fanStep;
    }
    const speed = this.getFanSpeed();
    if (
      this.deviceType === "humidifier" &&
      (isNight || speed <= HUMIDIFIER_NIGHT_SPEED)
    ) {
      return 0;
    }
    const distances = this.getFanSpeeds().map((s) => Math.abs(s - speed));
    const nearest = distances.indexOf(Math.min(...distances));
    return (nearest + 1) * this.fanStep;
  }

  async setRotationSpeed(value: CharacteristicValue) {
    this.fanSpeedDebouncer.call(value as number);
  }

  /** Debounced execution for fan speed changes */
  private async executeFanSpeedChange(
    hkSpeed: number,
    run: number,
  ): Promise<void> {
    if (run !== this.fanSpeedRun) {
      return;
    }
    const step = Math.round(hkSpeed / this.fanStep);
    const isNightMode = step === 1 && this.hasNightStep;
    const speed = this.getFanSpeeds()[step - 1];
    const target =
      step === 0 ? "Standby" : isNightMode ? "Night Mode" : `speed ${speed}`;
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setFanSpeed: ${hkSpeed}% → ${target}`,
    );

    try {
      await this.write("standby", step === 0);
      if (step === 0) {
        return;
      }
      const { state } = this.device;
      if (isNightMode) {
        await this.applyWrites(this.modes.setNight(state));
        return;
      }
      if (this.modes.isNight(state)) {
        this.nightModeLeftAt = Date.now();
      }
      for (const { attribute, value } of this.modes.setManual(state)) {
        if (run !== this.fanSpeedRun) {
          return;
        }
        // The speed is still sent if the device refuses one of these
        await this.device.setState(attribute, value);
      }
      const wait = this.nightModeLeftAt + NIGHT_MODE_EXIT_DELAY - Date.now();
      if (wait > 0) {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      if (run === this.fanSpeedRun) {
        // The device can have changed the speed since it was last read
        await this.write(this.modes.fanSpeedAttribute(state), speed, true);
      }
    } catch (error) {
      this.platform.log.error(
        `[${this.device.name}] Failed to set fan speed: ${error}`,
      );
      // Show the state the device still has
      if (run === this.fanSpeedRun) {
        this.requestedSpeed = undefined;
      }
      const C = this.platform.Characteristic;
      this.service.updateCharacteristic(C.Active, this.getActive());
      this.fanService?.updateCharacteristic(C.Active, this.getActive());
      this.handleFanspeedChange();
    } finally {
      if (run === this.fanSpeedRun) {
        this.requestedSpeed = undefined;
      }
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
    if (this.modes.humidifier) {
      // Auto mode is shared with the purifier, so only change the target
      this.platform.log.info(
        `[${this.device.name}] HomeKit → setTargetHumidity: ${valueToSet}%`,
      );
      if (!(await this.device.setState("autorh", valueToSet))) {
        this.showTargetHumidity();
      }
      return;
    }
    this.cancelFanSpeedChange();
    this.platform.log.info(
      `[${this.device.name}] HomeKit → setTargetHumidity: ${valueToSet}% - enabling auto mode`,
    );
    const attr = this.findHumidityTargetAttribute();
    if (attr) {
      if (!(await this.device.setState(attr, valueToSet))) {
        this.showTargetHumidity();
        return;
      }
      this.showTargetHumidity();
      await this.startAutoMode();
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
    this.showTargetHumidity();
    await this.startAutoMode();
  }

  private async startAutoMode(): Promise<void> {
    for (const { attribute, value } of this.switchToAuto()) {
      await this.device.setState(attribute, value);
    }
  }

  /** Show the target of the device, after a change that failed or was limited. */
  private showTargetHumidity() {
    this.humidifierService?.updateCharacteristic(
      this.platform.Characteristic.RelativeHumidityHumidifierThreshold,
      this.getTargetRelativeHumidity(),
    );
  }

  getCurrentHumidifierState(): CharacteristicValue {
    const C = this.platform.Characteristic;
    const { state, humidity } = this.device;
    const { INACTIVE, IDLE, HUMIDIFYING } =
      C.CurrentHumidifierDehumidifierState;
    const isActive = this.modes.humidifier
      ? this.getComboHumidifierActive()
      : this.getActive();
    if (isActive !== C.Active.ACTIVE) {
      return INACTIVE;
    }
    // Outside auto mode, a humidifier runs whatever the target is
    const followsTarget = !!this.modes.humidifier || this.isAutoMode();
    const isTargetReached =
      humidity !== undefined && humidity >= this.getTargetRelativeHumidity();
    const isIdle =
      this.getWaterLevel() === 0 ||
      (followsTarget && isTargetReached) ||
      (this.isAutoMode() && state.fanspeed === 0);
    return isIdle ? IDLE : HUMIDIFYING;
  }

  getTargetHumidifierState(): CharacteristicValue {
    // Always return HUMIDIFIER - dropdown is locked to single value
    // Auto and night mode have their own tiles
    return this.platform.Characteristic.TargetHumidifierDehumidifierState
      .HUMIDIFIER;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async setTargetHumidifierState(_value: CharacteristicValue) {
    // No-op - mode is locked to HUMIDIFIER
    // Auto and night mode have their own tiles
  }

  /** An empty tank shows as an open sensor. */
  getWaterTankState(): CharacteristicValue {
    const { CONTACT_DETECTED, CONTACT_NOT_DETECTED } =
      this.platform.Characteristic.ContactSensorState;
    return this.getWaterLevel() === 0 ? CONTACT_NOT_DETECTED : CONTACT_DETECTED;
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
