import { API, Logger } from "homebridge";

import { FORMER_PLATFORM_NAME, PLATFORM_NAME } from "./utils";
import { BlueAirPlatform } from "./platform";

/** Tells the owner of an entry with the former name what to change. */
class FormerPlatform {
  constructor(log: Logger) {
    log.error(
      `The platform name "${FORMER_PLATFORM_NAME}" no longer works. In config.json, change ` +
        `"platform": "${FORMER_PLATFORM_NAME}" to "platform": "${PLATFORM_NAME}", or remove this entry if it ` +
        "is a copy of one with the new name. Then restart Homebridge and its UI.",
    );
  }
}

/**
 * This method registers the platform with Homebridge
 */
module.exports = (api: API) => {
  api.registerPlatform(PLATFORM_NAME, BlueAirPlatform);
  api.registerPlatform(FORMER_PLATFORM_NAME, FormerPlatform);
};
