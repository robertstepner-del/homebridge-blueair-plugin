# Changelog

## v1.2.22

### Humidity
- Live humidity for DreamWell and other humidifiers that showed 0%. Thank you to Daniel Schwartz ([@danielschwartz](https://github.com/danielschwartz)), who found the cause and built the live feed
- Humidity, temperature and air quality for other models that showed none, such as H38i, H76i, SP4i, Protect and the 2-in-1s
- When a reading is missing the Home app keeps the last one, and the humidity sensor shows as inactive
- A humidifier in auto mode shows as idle once the target is reached, and any humidifier does when its tank is empty

### Updating
- The platform name in config.json is `BlueairHomebridgePlugin`, as in version 1.0.0. Entries with the name `blueair-plugin` keep working. Accessories, rooms and automations stay
- Restart Homebridge after the update, before you open the settings screen
- A humidifier that was shown as an air purifier becomes a humidifier, so automations on its purifier controls have to be made again
- The Russia region is gone, because its login server no longer exists

### Settings screen
- "Find my region" looks for the account in USA, Europe and Australia, with one login in each

### Fixes
- Auto and night mode work on Blue Signature, Pet Air Pro and Mini Restful; auto and the fan speed work on ComfortPure
- 100% is full speed on Blue Pure Max, Protect, Blue Signature and Pet Air Pro
- The fan speed chosen after night mode reaches the device, and auto mode stays on when it is chosen right after a fan speed
- The wick life of humidifiers shows as filter life
- Login in China uses the current servers
- An account that Blueair wants completed gets that message instead of "wrong password"
- Calls that Blueair refuses are not repeated, and a slow answer gets 20 seconds instead of 5
- The display comes back on at the brightness that was last used
- Air quality only shows the sensors that the device has
- The settings screen no longer writes the password to its debug log
- Node.js 26 is supported
- The plugin settings screen opens again
- Settings: the account is saved when no device is added, changes made between adding two devices are kept, and errors show their reason
- After a refused login the plugin waits 30 minutes or more for the next one, because repeated logins locked accounts
- New Device Region setting, for accounts whose devices are held in another region than the login
- Combined purifier and humidifier devices show a purifier and a humidifier
- A humidifier is recognised by what it reports, whatever its name
- A device that is missing when Homebridge starts is added when it appears; accessories of devices removed from the settings are removed
- Wrong values in config.json (region, polling interval, devices) no longer stop Homebridge
- Air quality follows the current reading, and very bad air no longer shows as excellent
- The filter change alert follows the filter life that is left
- A change that does not reach the device shows as failed in the Home app, or goes back to the old value; "off" is always sent
- Changing the fan speed no longer changes the target humidity, and the plugin no longer changes the fan speed by itself
- Unticked device options are respected; Night Light and Room can be set in the settings

## v1.2.0 (2026-02-03)

### Updates
- Fixed ESLint and Prettier formatting issues
- Moved Custom UI to correct `homebridge-ui` folder location
- Added `defaultDeviceConfig` export for UI server
- Updated documentation and README

## v1.0.0 (2026-02-03)

### Initial Release

First release of the homebridge-blueair-plugin.

### Features

#### Device Support
- **Air Purifiers** - Full support for BlueAir WiFi-connected air purifiers
- **Humidifiers** - Full support for BlueAir humidifier devices
- **Automatic Device Detection** - Intelligently detects device type and capabilities from API responses
- **Multi-Device Support** - Configure and control multiple BlueAir devices from a single platform

#### Authentication & Discovery
- **Simple Login** - Username/password authentication via BlueAir cloud API (AWS)
- **Custom UI Discovery** - Built-in device discovery in Homebridge Config UI X
- **Region Selection** - Support for Default (EU), Australia, China, Russia, and USA/Canada regions
- **Gigya OAuth Integration** - Secure authentication via Gigya identity platform

#### Air Purifier Controls
- **Power On/Off** - Active state control
- **Fan Speed** - Adjustable rotation speed with debounced slider
- **Auto Mode** - Toggle automatic air purification mode
- **Child Lock** - Lock physical controls
- **Germ Shield** - Toggle germ shield mode (when supported)
- **Night Mode** - Toggle night mode for quiet operation
- **LED Brightness** - Control LED indicator brightness as a lightbulb service

#### Humidifier Controls
- **Power On/Off** - Active state control
- **Fan Speed** - Adjustable rotation speed
- **Target Humidity** - Set desired humidity level (30-80%)
- **Water Level** - Monitor current water level
- **Night Light** - Control night light brightness
- **Auto Humidity Control** - Automatic humidity regulation

#### Sensors
- **PM 1.0** - Particulate matter 1 micron
- **PM 2.5** - Particulate matter 2.5 microns
- **PM 10** - Particulate matter 10 microns
- **Temperature** - Ambient temperature sensor
- **Humidity** - Relative humidity sensor
- **VOC** - Volatile organic compounds
- **Formaldehyde (HCHO)** - Formaldehyde concentration
- **Carbon Dioxide (CO₂)** - CO₂ levels
- **Nitrogen Dioxide (NO₂)** - NO₂ levels
- **Ozone (O₃)** - Ozone concentration
- **Air Quality Index (AQI)** - Calculated from PM2.5 readings

#### Filter Maintenance
- **Filter Life Level** - Monitor remaining filter life percentage
- **Filter Change Indicator** - Alert when filter needs replacement
- **Configurable Threshold** - Set custom filter change level

#### Configuration Options
- **Polling Interval** - Configurable API polling interval (default: 120 seconds)
- **Verbose Logging** - Enable detailed logging for troubleshooting
- **UI Debug Mode** - Debug mode for Custom UI development
- **Per-Device Settings** - Individual configuration for each device
- **Service Toggles** - Enable/disable LED, sensors, germ shield, night mode services

#### Technical Features
- **Event-Driven Architecture** - Efficient state management with EventEmitter pattern
- **Debounced Controls** - Smooth slider interactions without API spam
- **Mutex-Protected State** - Thread-safe state updates
- **Automatic Retry** - API call retry with exponential backoff
- **Capability Detection** - Dynamic feature detection from device state keys
- **Cached Accessories** - Restored accessories from Homebridge cache
