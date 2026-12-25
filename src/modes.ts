/**
 * How each kind of device reports and switches manual, auto and night.
 *
 * - Most devices have the flags "automode" and "nightmode".
 * - Blue Signature, Pet Air Pro and Mini Restful hold the preset in "apsubmode".
 * - ComfortPure has a preset and a fan speed for each "mainmode": fan, heat and
 *   cool. It has no night preset.
 */

import { BlueAirDeviceState } from "./api/BlueAirAwsApi";

export type StateWrite = {
  attribute: string;
  value: number | boolean;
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
};

const PRESET = { MANUAL: 1, AUTO: 2, NIGHT: 3 } as const;
const GEARS = [11, 37, 64, 91] as const;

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
};

const switchOff = (
  state: BlueAirDeviceState,
  ...attributes: string[]
): StateWrite[] =>
  attributes
    .filter((attribute) => attribute in state)
    .map((attribute) => ({ attribute, value: false }));

const signature = presetIn(() => "apsubmode");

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

export function getModeControls(state: BlueAirDeviceState): ModeControls {
  if ("fsp0" in state && "heatsubmode" in state) {
    return comfortPure;
  }
  if (
    "apsubmode" in state &&
    !("automode" in state) &&
    !("nightmode" in state)
  ) {
    return signature;
  }
  return flags;
}
