import { API } from "homebridge";

import { FORMER_PLATFORM_NAME, PLATFORM_NAME } from "./utils";
import { BlueAirPlatform } from "./platform";

/**
 * This method registers the platform with Homebridge
 */
module.exports = (api: API) => {
  api.registerPlatform(PLATFORM_NAME, BlueAirPlatform);
  api.registerPlatform(FORMER_PLATFORM_NAME, BlueAirPlatform);
};
