import { Region } from "../utils";

type AWSConfigValue = {
  restApiId: string;
  awsRegion: string;
  awsDomain: string;
};

type GigyaConfigValue = {
  host: string;
  apiKey: string;
};

const AWS_CONFIG: Partial<Record<Region, AWSConfigValue>> = {
  [Region.US]: {
    restApiId: "on1keymlmh",
    awsRegion: "us-east-2",
    awsDomain: "amazonaws.com",
  },
  [Region.EU]: {
    restApiId: "hkgmr8v960",
    awsRegion: "eu-west-1",
    awsDomain: "amazonaws.com",
  },
  [Region.CN]: {
    restApiId: "ftbkyp79si",
    awsRegion: "cn-north-1",
    awsDomain: "amazonaws.com.cn",
  },
};

const GIGYA_CONFIG: Record<Region, GigyaConfigValue> = {
  [Region.US]: {
    host: "accounts.us1.gigya.com",
    apiKey:
      "3_-xUbbrIY8QCbHDWQs1tLXE-CZBQ50SGElcOY5hF1euE11wCoIlNbjMGAFQ6UwhMY",
  },
  [Region.EU]: {
    host: "accounts.eu1.gigya.com",
    apiKey:
      "3_qRseYzrUJl1VyxvSJANalu_kNgQ83swB1B9uzgms58--5w1ClVNmrFdsDnWVQQCl",
  },
  [Region.CN]: {
    host: "accounts.cn1.sapcdm.cn",
    apiKey:
      "3_h3UEfJnA-zDpFPR9L4412HO7Mz2VVeN4wprbWYafPN1gX0kSnLcZ9VSfFi7bEIIU",
  },
  [Region.AU]: {
    host: "accounts.au1.gigya.com",
    apiKey:
      "3_Z2N0mIFC6j2fx1z2sq76R3pwkCMaMX2y9btPb0_PgI_3wfjSJoofFnBbxbtuQksN",
  },
};

export function getAwsConfig(region: Region): AWSConfigValue {
  return AWS_CONFIG[region] ?? AWS_CONFIG[Region.EU]!;
}

export function getGigyaConfig(region: Region): GigyaConfigValue {
  return GIGYA_CONFIG[region];
}

export const LOGIN_EXPIRATION = 3600 * 1000 * 24; // n hours in milliseconds
export const RELOGIN_MIN_TOKEN_AGE = 30 * 60 * 1000; // a token newer than this is not replaced when the cloud rejects it
export const LOGIN_REJECTED_DELAY = 30 * 60 * 1000; // wait after the first rejected login, doubles each time
export const LOGIN_REJECTED_MAX_DELAY = 6 * 3600 * 1000;
export const RATE_LIMIT_MAX_DELAY = 3600 * 1000; // longest wait that the cloud can ask for
export const BLUEAIR_API_TIMEOUT = 20 * 1000; // n seconds in milliseconds
export const MAX_RETRIES = 3;
export const TELEMETRY_INTERVAL = 5 * 60 * 1000; // the cloud adds readings every five minutes
export const TELEMETRY_MAX_AGE = 60 * 60 * 1000; // older readings are not current any more

/** One entry for each device. A datapoint is a time and a value per sensor. */
export type BlueAirTelemetryResponse = {
  sensors: string[];
  datapoints: (string | null)[][];
}[];

export type BlueAirDeviceStatusResponse = {
  deviceInfo: {
    id: string;
    configuration: {
      di: {
        name: string;
        hw?: string;
      };
      // Sensors by name, and groups that list sensors in "sn"
      ds?: Record<string, { sn?: string[] }>;
    };
    sensordata: {
      n: string;
      t: number;
      v: number | string;
    }[];
    states: {
      n: string;
      t: number;
      v?: number;
      vb?: boolean;
    }[];
  }[];
};
