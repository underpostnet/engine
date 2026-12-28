# EEPROM of {{nodeId}}

This bundle prepares the bootloader EEPROM of one {{model}}. Do it one time. The SD card is a tool for this
step only: the node runs with no SD card and no USB storage.

| Value          | Setting                            |
| -------------- | ---------------------------------- |
| TFTP server    | `{{tftpAddress}}` (`{{tftpNode}}`) |
| TFTP directory | `{{tftpPrefix}}`                   |
| Address        | {{address}}                        |
| Configuration  | SHA-256 `{{configSha256}}`         |

## Apply

1. Write Raspberry Pi OS Lite to an SD card. Copy this directory to its `bootfs` partition.
2. Start the Pi from the SD card and log in.
3. Read the plan, then apply it:

```bash
cd /boot/firmware/eeprom-bootstrap
sudo bash apply-eeprom-config.sh --dry-run
sudo bash apply-eeprom-config.sh
```

4. Disconnect the network cable, then start the Pi again: `sudo reboot`. With the cable, the Pi can start from the
   network at once.
5. Check the EEPROM, then stop the Pi:

```bash
cd /boot/firmware/eeprom-bootstrap
sudo bash verify-eeprom-config.sh
sudo shutdown -h now
```

6. Remove the SD card and each USB storage device. Connect the network cable.

## The firmware version does not change

`rpi-eeprom-config --apply` with no image takes the newest image of the system, which is a firmware update. The script
gives the tool the image of the version that the Pi runs now. When the system holds no such image, the script stops and
lists the versions. To approve another version, give its file and its digest:

```bash
sudo bash apply-eeprom-config.sh --image <file> --sha256 <digest>
```

## Recovery

- The previous configuration is in `previous-boot.conf` of this directory. Apply it with the same image:
  `sudo rpi-eeprom-config --apply previous-boot.conf <image>`.
- The Pi does not start at all: write "Misc utility images", "Bootloader" of Raspberry Pi Imager to an SD card, start
  the Pi from it, then do this procedure again.
- The Pi starts from the network and you need the SD card: disconnect the network cable.
