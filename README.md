<p align="center">
  <img alt="Homebridge and Blueair" src="./branding/Homebridge_x_Blueair.svg" width="500px">
</p>

# homebridge-blueair-plugin

Homebridge plugin for BlueAir air purifiers and humidifiers with cloud connectivity.

## Installation

**Option 1: Install via Homebridge Config UI X:**

Search for "BlueAir" in [homebridge-config-ui-x](https://github.com/oznu/homebridge-config-ui-x) and install `homebridge-blueair-plugin`.

**Option 2: Manually Install:**

```bash
sudo npm install -g homebridge-blueair-plugin
```

## Device Setup

1. Open **Homebridge Config UI X**
2. Go to **Plugins** → Find **Homebridge BlueAir Plugin**
3. Click **Settings** (gear icon)
4. Click **"Discover devices"**
5. Enter your BlueAir account credentials. Leave the region on "Find my region", or pick it yourself
6. Click **"Discover Devices on account"**
7. Click **Add** next to each device you want to control
8. Save the configuration and restart Homebridge

## Supported Devices

- **Air Purifiers** - BlueAir WiFi-connected air purifiers (e.g., Blue 3210i, HealthProtect series)
- **Humidifiers** - BlueAir humidifier devices
- **Combined purifiers and humidifiers** - BlueAir 2-in-1 and 2-in-1 Pro, shown as a purifier and a humidifier

> [!NOTE]
> This plugin only supports devices with cloud connectivity via AWS. Classic/legacy BlueAir devices are not supported.

## Features

### Air Purifier Controls
- Power on/off
- Fan speed control with debounced slider
- Auto mode toggle
- Child lock (lock physical controls)
- LED brightness control (as lightbulb service)
- Germ Shield mode (when supported)
- Night mode for quiet operation, at 25% of the fan slider (ComfortPure has none, 25% is its lowest speed)
- Mini Restful: the night light as a dimmer, and its three fan speeds at 50, 75 and 100%. It has no auto mode

### Humidifier Controls
- Power on/off
- Fan speed: 33% low, 67% medium, 100% high, 0% turns the device off. The slider is empty in Night Mode
- Target humidity (30-80%), which also turns Auto on
- Water level monitoring
- Auto, Night Mode and Night Light as their own tiles, named after the device ("Auto Humidifier"). In Auto the device picks the fan speed
- Wick Dry as its own on/off tile. It is also on while the device dries the wick by itself
- Display brightness as its own tile (off by default)
- Water tank sensor (off by default). HomeKit has no sensor for water, so it is a contact sensor: open is empty, closed is filled

### 2-in-1 Controls
- The purifier and the humidifier are two tiles, with the fan slider on the purifier and the target humidity on the humidifier ("Humidifier Bedroom")
- Auto is in the menu of the purifier, and is shared by both
- Night Mode, DermaSense and Mood Light as their own tiles. The 2-in-1 Pro only has Auto, Night Mode and DermaSense while it humidifies, so they turn the humidifier on
- Wick Dry and the water tank sensor, as for humidifiers

The tiles are separate accessories, so the Home app may put new ones in the default room. Move them to the room of the device once.

### Sensors
The plugin supports the following sensors when available on your device:

| Sensor | Description |
|--------|-------------|
| PM 2.5 / PM 10 | Particulate matter sensors |
| Temperature | Ambient temperature |
| Humidity | Relative humidity |
| VOC | Volatile organic compounds |
| Air Quality Index | Calculated from PM2.5, PM10 and VOC |

### Live Updates
Devices send their readings every few seconds, and a change made at the device or in the Blueair app shows in the Home app right away. Without that connection the plugin keeps polling.

### Filter Maintenance
- Filter life level monitoring
- Filter change indicator with configurable threshold

## Configuration Options

| Option | Description |
|--------|-------------|
| **Region** | BlueAir server region (Default/EU, Australia, China, USA) |
| **Device Region** | Region that holds your devices, if it differs from your login region. Try Default/EU if login works but Home app changes do not reach the device |
| **Polling Interval** | API polling interval in seconds (default: 120). Changes and readings arrive within seconds by themselves, so there is no need to lower it |
| **Verbose Logging** | Enable detailed logging for troubleshooting |
| **LED Service** | Show LED brightness as a lightbulb tile (not for humidifiers) |
| **Show Auto Tile** | Show the Auto on/off tile (humidifiers, default: on) |
| **Show Night Mode Tile** | Show the Night Mode on/off tile (humidifiers and 2-in-1s, default: on) |
| **Show DermaSense Tile** | Show the DermaSense on/off tile (2-in-1s, default: on) |
| **Show Wick Dry Tile** | Show the wick drying on/off tile (humidifiers and 2-in-1s, default: on) |
| **Show Night Light Tile** | Show the Night Light tile (humidifiers, default: on) |
| **Show Mood Light Tile** | Show the Mood Light tile (2-in-1s, default: on) |
| **Show Display Tile** | Show display brightness as a light tile (humidifiers, default: off) |
| **Show Water Tank Tile** | Show a contact sensor that is open when the water tank is empty (humidifiers and 2-in-1s, default: off) |
| **Air Quality Sensor** | Show air quality sensor service |
| **Temperature Sensor** | Show temperature sensor service |
| **Germ Shield** | Show germ shield switch (air purifiers) |
| **Night Light** | Show night light as a lightbulb tile (air purifiers) |
| **Filter Change Level** | Filter life left, in percent, at which the filter change alert shows (default: 10) |

## Login Problems

When BlueAir rejects a login, the plugin waits 30 minutes before the next attempt, and longer after each further rejection, up to 6 hours. Repeated failed logins lock the account. Correct the username, password or region in the plugin settings, then restart Homebridge to try again right away.

When BlueAir gets too many calls, it can say how long to wait. The plugin sends nothing until then, so changes in the Home app fail for that time.

## Automatic Device Detection

The plugin automatically detects device capabilities based on:
1. **State Keys** - Available state keys reported by the device. A device that reports a water level or a target humidity is set up as a humidifier
2. **Model Name** - Pattern matching against the model or name in the settings, for devices that the state keys do not tell apart

This allows the plugin to intelligently enable/disable features based on what your specific device supports.

## Credits

This plugin is based on the original work by [@kovapatrik](https://github.com/kovapatrik). Special thanks to him for creating and maintaining the homebridge-blueair-purifier plugin.

If you'd like to support kovapatrik's work:
- [GitHub](https://github.com/kovapatrik)
- [Buy Me a Coffee](https://www.buymeacoffee.com/kovapatrik)

Original inspiration from the work of [@fsj21](https://github.com/fjs21) on the Amazon Web Services (AWS) API and construction of the documentation.

### Trademarks

Apple and HomeKit are registered trademarks of Apple Inc.
BlueAir is a trademark of Unilever Corporation
