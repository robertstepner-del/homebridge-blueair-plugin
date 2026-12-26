import { Logger } from "homebridge";
import { Region } from "../utils";
import GigyaApi, { LoginRejectedError } from "./GigyaApi";
import {
  BLUEAIR_API_TIMEOUT,
  BlueAirDeviceStatusResponse,
  BlueAirTelemetryResponse,
  LOGIN_EXPIRATION,
  LOGIN_REJECTED_DELAY,
  LOGIN_REJECTED_MAX_DELAY,
  MAX_RETRIES,
  RELOGIN_MIN_TOKEN_AGE,
  TELEMETRY_INTERVAL,
  TELEMETRY_MAX_AGE,
  getAwsConfig,
} from "./Consts";
import {
  RateLimitError,
  getRetryAt,
  isRateLimitBody,
  isRateLimitStatus,
} from "./RateLimit";
import { Mutex } from "async-mutex";
import { LiveFeed } from "./LiveFeed";

export type BlueAirDeviceDiscovery = {
  mac: string;
  "mcu-firmware": string;
  name: string;
  type: string;
  "user-type": string;
  uuid: string;
  "wifi-firmware": string;
};

export type FullBlueAirDeviceState = BlueAirDeviceState &
  BlueAirDeviceSensorData;

export type BlueAirDeviceState = {
  cfv?: string;
  germshield?: boolean;
  gsnm?: boolean;
  standby?: boolean;
  fanspeed?: number;
  childlock?: boolean;
  nightmode?: boolean;
  mfv?: string;
  automode?: boolean;
  ofv?: string;
  brightness?: number;
  safetyswitch?: boolean;
  filterusage?: number;
  disinfection?: boolean;
  disinftime?: number;
  // Humidifier specific
  wlevel?: number; // Water level (0-100)
  autorh?: number; // Auto target relative humidity
  wickusage?: number; // Wick filter usage
  wickdrys?: boolean; // Drying the wick right now
  nlbrightness?: number; // Night light brightness
  nlstepless?: number; // Night light brightness of Mini Restful (0-100)
  [key: string]: string | number | boolean | undefined;
};

export type BlueAirDeviceSensorData = {
  fanspeed?: number;
  hcho?: number;
  humidity?: number;
  pm1?: number;
  pm10?: number;
  pm2_5?: number;
  temperature?: number;
  voc?: number;
  co2?: number;
  no2?: number;
  o3?: number;
  noxDensity?: number;
  [key: string]: string | number | boolean | undefined;
};

export type BlueAirDeviceStatus = {
  id: string;
  name: string;
  hardware?: string;
  state: BlueAirDeviceState;
  sensorData: BlueAirDeviceSensorData;
};

/** Gets what a device sends between two status requests. */
export type LiveListener = {
  onReadings: (id: string, readings: BlueAirDeviceSensorData) => void;
  onStates: (id: string, states: Record<string, unknown>) => void;
};

type BlueAirSetStateBody = {
  n: string;
  v?: number;
  vb?: boolean;
};

export const BlueAirDeviceSensorDataMap: Record<
  string,
  keyof BlueAirDeviceSensorData
> = {
  fsp0: "fanspeed",
  hcho: "hcho",
  h: "humidity",
  pm1: "pm1",
  pm10: "pm10",
  pm2_5: "pm2_5",
  t: "temperature",
  tVOC: "voc",
  voc: "voc",
  co2: "co2",
  no2: "no2",
  o3: "o3",
  nox: "noxDensity",
};

/** Reads the user id that the device endpoints expect from the access token. */
function getTokenUsername(accessToken: string): string {
  try {
    const payload = accessToken.split(".")[1];
    return JSON.parse(Buffer.from(payload, "base64").toString()).username ?? "";
  } catch {
    return "";
  }
}

/** The cloud answered and refused the call, so sending it again is no use. */
class RefusedError extends Error {}

/** The cloud did not accept the access token. */
class UnauthorizedError extends RefusedError {}

export const validHumidity = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= 100;

type DeviceInfo = BlueAirDeviceStatusResponse["deviceInfo"][number];

/** The known sensors by our names. The cloud sends some values as text. */
const toReadings = (
  sensors: [name: string, value: unknown][],
): BlueAirDeviceSensorData =>
  Object.fromEntries(
    sensors
      .filter(
        ([name, value]) =>
          name in BlueAirDeviceSensorDataMap &&
          (value ?? "") !== "" &&
          Number.isFinite(Number(value)),
      )
      .map(([name, value]) => [
        BlueAirDeviceSensorDataMap[name],
        Number(value),
      ]),
  );

/** The readings that a device takes but that its status leaves out. */
function getMissingSensors({ configuration, sensordata }: DeviceInfo) {
  const groups = Object.entries(configuration?.ds ?? {});
  const names = new Set(
    groups.flatMap(([name, { sn }]) => [name, ...(sn ?? [])]),
  );
  return [...names].filter(
    (name) =>
      name in BlueAirDeviceSensorDataMap &&
      // The states hold the fan speed
      name !== "fsp0" &&
      !sensordata?.some(({ n }) => n === name),
  );
}

export default class BlueAirAwsApi {
  private readonly gigyaApi: GigyaApi;

  private last_login: number;
  private pendingLogin?: Promise<void>;
  private rejectedLogins = 0;
  private lastRejection?: LoginRejectedError;
  /** Time (ms since epoch) until which Blueair wants no calls. */
  private limitedUntil = 0;
  /** The same for logins. A valid token works on during that time. */
  private loginLimitedUntil = 0;

  private mutex: Mutex;

  private accessToken: string;
  private idToken: string;
  private userId: string;
  private blueAirApiUrl: string;
  private readonly liveFeed?: LiveFeed;
  private readonly telemetry = new Map<
    string,
    {
      askedAt: number;
      failed: boolean;
      readAt: number;
      readings: BlueAirDeviceSensorData;
    }
  >();

  constructor(
    username: string,
    password: string,
    region: Region,
    private readonly logger: Logger,
    cloudRegion: Region = region,
    listener?: LiveListener,
  ) {
    const config = getAwsConfig(cloudRegion);
    if (listener) {
      this.liveFeed = new LiveFeed(config.awsRegion, logger);
      this.liveFeed.onStates = listener.onStates;
      this.liveFeed.onSensors = (id, sensors) =>
        listener.onReadings(
          id,
          // The states hold the fan speed
          toReadings(sensors.filter(([name]) => name !== "fsp0")),
        );
      // A new login hands the feed new credentials. If it fails, the token of
      // the last one works on.
      this.liveFeed.onAuthStale = () => {
        this.login().catch((error) =>
          this.logger.debug(`No new login for live updates: ${error}`),
        );
      };
    }
    this.blueAirApiUrl = `https://${config.restApiId}.execute-api.${config.awsRegion}.${config.awsDomain}/prod/c`;

    this.mutex = new Mutex();

    this.logger
      .debug(`Creating BlueAir API instance with config: ${JSON.stringify(config)} and username: ${username}\
    and region: ${region}, cloud region: ${cloudRegion}`);

    this.gigyaApi = new GigyaApi(username, password, region, logger);

    this.last_login = 0;
    this.accessToken = "";
    this.idToken = "";
    this.userId = "";
  }

  /**
   * Find the region that has the account and its devices, for the settings
   * screen. Logs in once in each region at most, because failed logins lock the
   * account. China is left out, as it is a separate service.
   */
  static async findRegion(username: string, password: string, logger: Logger) {
    let signedIn: Region | undefined;
    for (const region of [Region.US, Region.EU, Region.AU]) {
      const api = new BlueAirAwsApi(username, password, region, logger);
      try {
        await api.login();
        signedIn ??= region;
        const devices = await api.getDevices();
        if (devices.length > 0) {
          const ids = devices.map(({ uuid }) => uuid);
          await api.getDeviceStatus(devices[0].name, ids);
          return { api, region, devices };
        }
      } catch (error) {
        const isOtherRegion =
          error instanceof LoginRejectedError
            ? error.isUnknownLogin
            : error instanceof RefusedError;
        if (!isOtherRegion) {
          throw error;
        }
        if (error instanceof RefusedError) {
          signedIn ??= region;
        }
      }
      logger.debug(`No devices for this account in region ${region}`);
    }
    throw new Error(
      signedIn
        ? `The login works in region ${signedIn}, but no devices were found. Pick that region and set the Device Region`
        : "USA, Europe and Australia do not know this username and password. Check them, or pick the region by hand",
    );
  }

  /**
   * Log in, sharing one attempt between callers. After a rejected login, calls
   * fail without contacting Blueair until the waiting time is over, because
   * repeated failed logins lock the account.
   */
  async login(): Promise<void> {
    this.checkRateLimit(Math.max(this.limitedUntil, this.loginLimitedUntil));
    if (this.lastRejection && Date.now() < this.lastRejection.retryAt) {
      throw this.lastRejection;
    }
    this.pendingLogin ??= this.performLogin().finally(() => {
      this.pendingLogin = undefined;
    });
    return this.pendingLogin;
  }

  private async performLogin(): Promise<void> {
    try {
      await this.requestTokens();
      this.rejectedLogins = 0;
      this.lastRejection = undefined;
    } catch (error) {
      if (error instanceof LoginRejectedError) {
        const delay = Math.min(
          LOGIN_REJECTED_DELAY * 2 ** this.rejectedLogins,
          LOGIN_REJECTED_MAX_DELAY,
        );
        this.rejectedLogins++;
        error.retryAt = Date.now() + delay;
        this.lastRejection = error;
      }
      if (error instanceof RateLimitError) {
        this.loginLimitedUntil = error.retryAt;
      }
      throw error;
    }
  }

  /** Fails without a call while Blueair wants none. */
  private checkRateLimit(limitedUntil: number): void {
    const wait = limitedUntil - Date.now();
    if (wait > 0) {
      throw new RateLimitError(
        `API rate limit exceeded. Blueair accepts calls again in ${Math.ceil(wait / 1000)} seconds`,
        limitedUntil,
      );
    }
  }

  private async requestTokens(): Promise<void> {
    this.logger.debug("Logging in...");

    const { token, secret } = await this.gigyaApi.getGigyaSession();
    const { jwt } = await this.gigyaApi.getGigyaJWT(token, secret);
    const { accessToken, idToken } = await this.getAwsAccessToken(jwt);

    this.last_login = Date.now();
    this.accessToken = accessToken;
    this.idToken = idToken;
    this.userId = getTokenUsername(accessToken);

    this.logger.debug("Logged in");
  }

  close(): void {
    this.liveFeed?.close();
  }

  async checkTokenExpiration(): Promise<void> {
    if (LOGIN_EXPIRATION < Date.now() - this.last_login) {
      this.logger.debug("Token expired, logging in again");
      return await this.login();
    }
    return;
  }

  async getDevices(): Promise<BlueAirDeviceDiscovery[]> {
    await this.checkTokenExpiration();

    this.logger.debug("Getting devices...");

    const response = await this.withValidToken(() =>
      this.apiCall("/registered-devices", undefined, "GET"),
    );

    if (!response.devices) {
      throw new Error("getDevices error: no devices in response");
    }

    const devices = response.devices as BlueAirDeviceDiscovery[];
    this.logger.debug(
      `Device discovery response: ${JSON.stringify(devices.map((d) => ({ name: d.name, type: d.type, uuid: d.uuid })))}`,
    );
    return devices;
  }

  async getDeviceStatus(
    accountUuid: string,
    uuids: string[],
  ): Promise<BlueAirDeviceStatus[]> {
    await this.checkTokenExpiration();

    const body = {
      deviceconfigquery: uuids.map((uuid) => ({
        id: uuid,
        r: { r: ["sensors"] },
      })),
      includestates: true,
      eventsubscription: {
        include: uuids.map((uuid) => ({ filter: { o: `= ${uuid}` } })),
      },
    };
    const data = await this.withValidToken(() =>
      this.apiCall<BlueAirDeviceStatusResponse>(
        `/${this.userId || accountUuid}/r/initial`,
        body,
      ),
    );

    if (!data.deviceInfo) {
      throw new Error("getDeviceStatus error: no deviceInfo in response");
    }

    const deviceStatuses: BlueAirDeviceStatus[] = data.deviceInfo.map(
      (device) => {
        // A reply can leave out parts of a device, for example while it is offline
        const deviceName = device.configuration?.di?.name ?? "";

        const sensorData = toReadings(
          (device.sensordata ?? []).map(({ n, v }) => [n, v]),
        );

        // Parse device states - value can be numeric (v) or boolean (vb)
        const state: BlueAirDeviceState = {};
        for (const s of device.states ?? []) {
          const value = s.v ?? s.vb;
          if (value !== undefined) {
            state[s.n] = value;
          } else {
            this.logger.debug(
              `getDeviceStatus: unknown state ${JSON.stringify(s)}`,
            );
          }
        }

        return {
          id: device.id,
          name: deviceName,
          hardware: device.configuration?.di?.hw,
          sensorData,
          state,
        };
      },
    );

    this.liveFeed?.watch(deviceStatuses.map(({ id }) => id));
    for (const [i, device] of data.deviceInfo.entries()) {
      const readings = await this.getTelemetry(device, accountUuid);
      const status = deviceStatuses[i];
      // Names the humidity also when it is missing, so that it counts as such
      status.sensorData = {
        humidity: undefined,
        ...readings,
        ...status.sensorData,
      };
    }
    return deviceStatuses;
  }

  /**
   * The latest of the five-minute averages that the cloud keeps, for readings
   * that the status leaves out. Most newer models only report them here.
   */
  private async getTelemetry(
    device: DeviceInfo,
    accountUuid: string,
  ): Promise<BlueAirDeviceSensorData> {
    const sensors = getMissingSensors(device);
    if (sensors.length === 0) {
      return {};
    }
    const now = Date.now();
    let known = this.telemetry.get(device.id);
    if (!known || now - known.askedAt >= TELEMETRY_INTERVAL) {
      known = {
        failed: false,
        readAt: 0,
        readings: {},
        ...known,
        askedAt: now,
      };
      this.telemetry.set(device.id, known);
      const query = new URLSearchParams([
        ["did", device.id],
        ["from", `${Math.floor((now - TELEMETRY_MAX_AGE) / 1000)}`],
        ["to", `${Math.floor(now / 1000)}`],
        ...sensors.map((name): [string, string] => ["s", name]),
      ]);
      try {
        const [history] = await this.withValidToken(() =>
          this.apiCall<BlueAirTelemetryResponse>(
            `/${this.userId || accountUuid}/r/telemetry/5m/historical?${query}`,
            undefined,
            "GET",
          ),
        );
        for (const [time, ...values] of history?.datapoints ?? []) {
          const readAt = Number(time) * 1000;
          if (readAt >= known.readAt) {
            known.readAt = readAt;
            known.readings = toReadings(
              history.sensors.map((name, i) => [name, values[i]]),
            );
          }
        }
        known.failed = false;
      } catch (error) {
        this.logger[known.failed ? "debug" : "warn"](
          `[${device.configuration?.di?.name}] Could not get the sensor readings: ${(error as Error).message}`,
        );
        known.failed = true;
      }
    }
    return now - known.readAt < TELEMETRY_MAX_AGE ? known.readings : {};
  }

  async setDeviceStatus(
    uuid: string,
    state: string,
    value: number | boolean,
  ): Promise<void> {
    await this.checkTokenExpiration();

    this.logger.debug(`setDeviceStatus: ${uuid} ${state} ${value}`);

    const body: BlueAirSetStateBody = {
      n: state,
    };

    if (typeof value === "number") {
      body.v = value;
    } else if (typeof value === "boolean") {
      body.vb = value;
    } else {
      throw new Error(`setDeviceStatus: unknown value type ${typeof value}`);
    }

    const response = await this.withValidToken(() =>
      this.apiCall(`/${uuid}/a/${state}`, body),
    );
    this.logger.debug(`setDeviceStatus response: ${JSON.stringify(response)}`);
  }

  private async getAwsAccessToken(
    jwt: string,
  ): Promise<{ accessToken: string; idToken: string }> {
    this.logger.debug("Getting AWS access token...");

    const response = await this.apiCall("/login", undefined, "POST", {
      Authorization: `Bearer ${jwt}`,
      idtoken: jwt,
    });

    if (!response.access_token) {
      // The body can hold credentials, so leave it out
      throw isRateLimitBody(JSON.stringify(response))
        ? new RateLimitError("API rate limit exceeded during login")
        : new Error("AWS access token missing from login response");
    }

    this.liveFeed?.setAuth(response);
    this.logger.debug("AWS access token received");
    return {
      accessToken: response.access_token,
      idToken: response.id_token ?? jwt,
    };
  }

  /**
   * Log in again and repeat the call if the cloud no longer accepts the token.
   * A token that is still new is not replaced, so that a cloud that keeps
   * refusing does not cause a login with every call.
   */
  private async withValidToken<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (
        !(error instanceof UnauthorizedError) ||
        Date.now() - this.last_login < RELOGIN_MIN_TOKEN_AGE
      ) {
        throw error;
      }
      this.logger.debug("Token rejected, logging in again");
      this.last_login = 0;
      await this.login();
      return call();
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async apiCall<T = any>(
    url: string,
    data?: object,
    method = "POST",
    headers?: object,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.mutex.runExclusive(async () => {
          this.checkRateLimit(this.limitedUntil);
          try {
            return await this.send<T>(url, data, method, headers);
          } catch (error) {
            // Noted before the next call in line starts
            if (error instanceof RateLimitError) {
              this.limitedUntil = error.retryAt;
            }
            throw error;
          }
        });
      } catch (error) {
        const { name } = error as Error;
        if (name === "TimeoutError") {
          // The call can still have gone through
          throw new Error(
            `Blueair did not answer within ${BLUEAIR_API_TIMEOUT / 1000} seconds`,
          );
        }
        if (
          error instanceof RefusedError ||
          error instanceof RateLimitError ||
          attempt > MAX_RETRIES
        ) {
          throw error;
        }
        this.logger.debug(
          `API call failed: ${error}. Retrying in ${attempt}s...`,
        );
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
      }
    }
  }

  private async send<T>(
    url: string,
    data: object | undefined,
    method: string,
    headers?: object,
  ): Promise<T> {
    const response = await fetch(`${this.blueAirApiUrl}${url}`, {
      method: method,
      headers: {
        Accept: "*/*",
        Connection: "keep-alive",
        "Accept-Encoding": "gzip, deflate, br",
        Authorization: `Bearer ${this.accessToken}`,
        idtoken: this.idToken,
        ...headers,
      },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(BLUEAIR_API_TIMEOUT),
    });
    // An error reply is not always JSON, so read it as text first
    const text = await response.text();
    const { status, statusText } = response;
    if (status === 200) {
      // The reply to a change can be a bare word
      return (/^\s*[[{"]/.test(text) ? JSON.parse(text) : text) as T;
    }

    // The reply to a login can hold credentials
    const detail = url === "/login" ? "" : `, ${text}`;
    if (isRateLimitStatus(status) || isRateLimitBody(text)) {
      throw new RateLimitError(
        `API rate limit exceeded (status ${status})${detail}`,
        getRetryAt(response),
      );
    }
    const message = `API call error with status ${status}: ${statusText}${detail}`;
    if (status === 401 && url !== "/login") {
      throw new UnauthorizedError(message);
    }
    throw status < 500 ? new RefusedError(message) : new Error(message);
  }
}
