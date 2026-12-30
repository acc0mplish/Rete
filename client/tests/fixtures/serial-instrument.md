# Synthetic serial instrument fixture

From `client/` on a POSIX host with Python 3 and a Node version with native TypeScript stripping:

```sh
node --test tests/serial-instrument.test.ts tests/usb-passthrough.test.ts tests/usb-preview-policy.test.ts
node --test tests/usb-preview-profile.test.ts
python3 tests/fixtures/check_serial_instrument.py
```

Python creates two anonymous PTY pairs for consecutive attachments of one generated instrument. It writes fixed voltage samples to each master and passes slave descriptors directly to Node. The runner reads only those descriptors. The first master closes after an acknowledged partial frame. The second attachment needs fresh approval and rejects the leftover suffix. The runner treats EOF or PTY EIO as unplug.

The session accepts printable ASCII JSON records terminated by LF, up to 64 bytes before LF. The two fields are integer `milliunits` (absolute value at most 1,000,000,000) and the literal `unit` value `volt`. Invalid or oversized records are discarded through the next LF. Approved readings update local status only.

The browser opt-in entry exposes the synthetic session alongside the existing preview. The PTY and process adapters exist only in the fixture.
