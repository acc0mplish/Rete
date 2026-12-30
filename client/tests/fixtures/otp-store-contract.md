# macOS OTP store contract

Run from the repository root on macOS with Python 3 and Apple Command Line Tools already installed.

```sh
python3 -B client/tests/fixtures/check_otp_store.py
```

The runner builds one ARC Objective-C executable in a private directory under
`/private/tmp`. The fixture includes `totp_store.m` and binds its two Security
calls to signature-matched static stubs during preprocessing. It uses the SDK's
Security constants and checks the real `LAContext.interactionNotAllowed`
property. The runner checks undefined imports with `nm -u -j` and rejects any
`_Sec*` function import before execution. Temporary files are removed on exit.

The stubs check the service and account, Data Protection Keychain selection,
device-only accessibility while unlocked, disabled sync, and blocked interaction.
The fixture checks add and read limits, duplicate, locked, denied and canceled
statuses, malformed and missing replies, and Objective-C exceptions. Failed
reads must clear the borrowed output slot within the ABI bound. Successful reads
must leave the unused tail cleared. A canary checks writes past the slot.

All values are synthetic. Successful fixture execution must be silent and leave
the same entries in the temporary directory. The runner reports fixed diagnostics
and assertion line numbers. These checks cover source behavior under stubbed
responses. Actual Keychain enforcement, OS-wide logging, settings and backup
behavior require separate evidence.
