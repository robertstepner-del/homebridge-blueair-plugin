/**
 * How each kind of device reports and switches manual, auto and night.
 *
 * - Most devices have the flags "automode" and "nightmode".
 * - Blue Signature, Pet Air Pro and Mini Restful hold the preset in "apsubmode".
 *   Mini Restful has no auto preset.
 * - ComfortPure has a preset and a fan speed for each "mainmode": fan, heat and
 *   cool. It has no night preset.
 * - 2-in-1: "mode" holds the preset and "hummode" switches the humidifier.
 * - 2-in-1 Pro: "mainmode" switches the humidifier and "humsubmode" holds the
 *   preset, which only applies while humidifying.
 */

import { BlueAirDeviceState } from "./api/BlueAirAwsApi";

export type StateWrite = {
  attribute: string;
  value: number | boolean;
  // Send the value even if the device already reports it
  force?: boolean;
};

export type ModeControls = {
  isAuto(state: BlueAirDeviceState): boolean;
  isNight(state: BlueAirDeviceState): boolean;
  setAuto(state: BlueAirDeviceState): StateWrite[];
  setNight(state: BlueAirDeviceState): StateWrite[];
  setManual(state: BlueAirDeviceState): StateWrite[];
  /** The state that holds the manual fan speed. */
  fanSpeedAttribute(state: BlueAirDeviceState): string;
  /** The four fan gears, for devices without night mode on the fan slider. */
  gears?: readonly number[];
  /** The air for the skin, a preset that only 2-in-1s have. */
  dermaSense?: {
    isOn(state: BlueAirDeviceState): boolean;
    set(state: BlueAirDeviceState): StateWrite[];
  };
  /** The night light or mood light: its state, and how that holds the level. */
  light: { attribute: string; hasPercent: boolean };
  /** Set for devices without a sensor that an auto mode could follow. */
  hasNoAuto?: boolean;
  /** Set only for devices that purify and humidify at the same time. */
  humidifier?: {
    isOn(state: BlueAirDeviceState): boolean;
    set(on: boolean): StateWrite[];
  };
};

const PRESET = { MANUAL: 1, AUTO: 2, NIGHT: 3, DERMASENSE: 5 } as const;
const GEARS = [11, 37, 64, 91] as const;

const STEP_LIGHT = { attribute: "nlbrightness", hasPercent: false };
const PERCENT_LIGHT = { attribute: "nlbrightness", hasPercent: true };

const PRO_PURIFY_ONLY = 0;
const PRO_HUMIDIFY = 5;

/** A device that holds its preset in one state. */
const presetIn = (
  attribute: (state: BlueAirDeviceState) => string,
): ModeControls => {
  const is = (value: number) => (state: BlueAirDeviceState) =>
    state[attribute(state)] === value;
  const set = (value: number) => (state: BlueAirDeviceState) => [
    { attribute: attribute(state), value },
  ];
  return {
    isAuto: is(PRESET.AUTO),
    isNight: is(PRESET.NIGHT),
    setAuto: set(PRESET.AUTO),
    setNight: set(PRESET.NIGHT),
    setManual: set(PRESET.MANUAL),
    fanSpeedAttribute: () => "fanspeed",
    light: STEP_LIGHT,
  };
};

const flags: ModeControls = {
  isAuto: (state) => state.automode === true,
  isNight: (state) => state.nightmode === true,
  setAuto: () => [{ attribute: "automode", value: true }],
  setNight: (state) => [
    ...switchOff(state, "automode"),
    "nightmode" in state
      ? { attribute: "nightmode", value: true }
      : { attribute: "fanspeed", value: 0 },
  ],
  setManual: (state) => switchOff(state, "nightmode", "automode"),
  fanSpeedAttribute: () => "fanspeed",
  light: STEP_LIGHT,
};

const switchOff = (
  state: BlueAirDeviceState,
  ...attributes: string[]
): StateWrite[] =>
  attributes
    .filter((attribute) => attribute in state)
    .map((attribute) => ({ attribute, value: false }));

const signature = presetIn(() => "apsubmode");

const miniRestful: ModeControls = {
  ...signature,
  isAuto: () => false,
  hasNoAuto: true,
  light: { attribute: "nlstepless", hasPercent: true },
};

const comfortPure: ModeControls = {
  ...presetIn(
    ({ mainmode }) =>
      ["apsubmode", "heatsubmode", "coolsubmode"][Number(mainmode)] ??
      "apsubmode",
  ),
  isNight: () => false,
  fanSpeedAttribute: ({ mainmode }) =>
    ["fsp0", "heatfs", "coolfs"][Number(mainmode)] ?? "fsp0",
  gears: GEARS,
};

const combo: ModeControls = {
  ...presetIn(() => "mode"),
  dermaSense: {
    isOn: (state) => state.mode === PRESET.DERMASENSE,
    set: () => [{ attribute: "mode", value: PRESET.DERMASENSE }],
  },
  light: PERCENT_LIGHT,
  gears: GEARS,
  humidifier: {
    isOn: (state) => state.hummode === true,
    set: (on) => [{ attribute: "hummode", value: on }],
  },
};

const isProHumidifying = (state: BlueAirDeviceState) =>
  state.mainmode !== undefined && state.mainmode !== PRO_PURIFY_ONLY;

const proPreset = presetIn(() => "humsubmode");

const setProPreset = (state: BlueAirDeviceState, value: number) =>
  isProHumidifying(state)
    ? [{ attribute: "humsubmode", value }]
    : [
        { attribute: "mainmode", value: PRO_HUMIDIFY },
        { attribute: "humsubmode", value, force: true },
      ];

const comboPro: ModeControls = {
  isAuto: (state) => isProHumidifying(state) && proPreset.isAuto(state),
  isNight: (state) => isProHumidifying(state) && proPreset.isNight(state),
  setAuto: (state) => setProPreset(state, PRESET.AUTO),
  setNight: (state) => setProPreset(state, PRESET.NIGHT),
  dermaSense: {
    isOn: (state) =>
      isProHumidifying(state) && state.humsubmode === PRESET.DERMASENSE,
    set: (state) => setProPreset(state, PRESET.DERMASENSE),
  },
  // Purify-only already runs at a manual fan speed
  setManual: (state) =>
    isProHumidifying(state) ? proPreset.setManual(state) : [],
  fanSpeedAttribute: () => "fanspeed",
  light: STEP_LIGHT,
  gears: GEARS,
  humidifier: {
    isOn: isProHumidifying,
    set: (on) => [
      { attribute: "mainmode", value: on ? PRO_HUMIDIFY : PRO_PURIFY_ONLY },
    ],
  },
};

export function getModeControls(state: BlueAirDeviceState): ModeControls {
  if ("mode" in state && "hummode" in state) {
    return combo;
  }
  if ("mainmode" in state && "humsubmode" in state && "apsubmode" in state) {
    return comboPro;
  }
  if ("fsp0" in state && "heatsubmode" in state) {
    return comfortPure;
  }
  if (
    "apsubmode" in state &&
    !("automode" in state) &&
    !("nightmode" in state)
  ) {
    return "nlstepless" in state ? miniRestful : signature;
  }
  return flags;
}
