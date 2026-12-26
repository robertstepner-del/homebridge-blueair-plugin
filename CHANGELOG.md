# Changelog

## v2.1.0

### Live updates
- Changes made on the device or in the Blueair app show up in the Home app within seconds, for all states and sensors. Before, only humidity was live and the rest waited for the next poll
- The plugin still polls at the set interval. If live updates are not available, polling carries on alone

### Humidifiers and 2-in-1 devices
- New: Wick Dry, an on/off tile that starts or stops drying the wick, and shows when the device does it by itself. A setting hides it. The new tile can land in the default room

### Mini Restful
- New: the night light, as a dimmer from 0 to 100%. The Night Light setting hides it
- The fan slider sets the three fan speeds of the device at 50, 75 and 100%. 25% is still night mode
- Auto is gone from the menu, because the device has no auto mode

### Other
- When Blueair limits the number of calls, the plugin waits as long as Blueair asks before it tries again, up to an hour
- A mood light with a level from 0 to 100% turns on at its last level, also after a restart
- A rate limit at the login service no longer counts as a wrong password

## v2.0.0

### Breaking change
- The old platform name `blueair-plugin` no longer works. If config.json has `"platform": "blueair-plugin"`, change it to `"platform": "BlueairHomebridgePlugin"`, then restart Homebridge and its UI before you open the settings screen. Entries that already have the new name need no change
- Homebridge removes the accessories of the old name and adds them again after the change, so their rooms and automations may have to be set up again. If Homebridge runs with "Keep Orphans", remove them from its cache first
- The plugin no longer writes a settings file to the Homebridge storage folder

### Humidifiers in the Home app
- Auto, Night Mode and Night Light are tiles of their own, named after the device ("Auto Humidifier"). Each has a setting to hide it. The Home app lists Auto and Night Mode as fans, beside the humidifier
- In Auto the device picks the fan speed, and the fan slider follows it. Moving the fan slider turns Auto off
- The fan slider only sets the speed: 33, 67 and 100%. It no longer turns on night mode, and is empty while Night Mode is on
- Turning Night Mode off goes back to Auto if Auto was on before
- The display light is an optional tile, off by default. The LED and Night Light settings no longer apply to humidifiers
- The humidity slider goes back to 30 or 80% when it is moved beyond them

### 2-in-1 devices in the Home app
- The humidifier is a tile of its own ("Humidifier Bedroom"), next to the purifier. Auto stays in the menu of the purifier
- New: DermaSense, as an on/off tile like Night Mode
- Night Mode and the mood light are tiles of their own ("Mood Light Bedroom"). The mood light was called Night Light before
- Each of these tiles has a setting to hide it. The old Night Mode setting is gone
- Turning Night Mode or DermaSense off goes back to Auto if Auto was on before

### Water tank sensor
- New for humidifiers and 2-in-1s, off by default. HomeKit has no sensor for water, so it is a contact sensor: open is empty, closed is filled

### Updating
- New tiles can land in the default room. Move them to the room of the device once
- Automations that use the display or night light of a humidifier, or set its fan to 25% for night mode, have to be made again
- The same goes for automations that use the humidifier, mood light or night mode of a 2-in-1
- Nothing changes for air purifiers, apart from the platform name

### Other
- The package and the settings screen's schema follow the checks for verified Homebridge plugins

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
