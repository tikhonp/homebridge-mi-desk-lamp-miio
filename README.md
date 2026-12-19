# Install Mi Desk Lamp (MJTD01YL) on Homebridge 2

[![verified-by-homebridge](https://img.shields.io/badge/_-verified-blueviolet?color=%23491F59&style=flat&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

1. Open Plugins in Homebridge UI, search for `homebridge-mi-desk-lamp-miio`, and select Install.
2. Open Settings for Mi Desk Lamp (miIO) and add one or more lamps. For each lamp, enter its IPv4 address and 32-character hexadecimal local miIO token. The lamp name is optional.
3. Save and restart Homebridge.

If you upgrade from 1.0.x, your lamp keeps working. Include it when you switch to the Lamps list.

To get a lamp's token, use [Xiaomi-cloud-tokens-extractor](https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor).
