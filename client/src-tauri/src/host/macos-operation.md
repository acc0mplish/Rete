# macOS screen capture permission evidence

ScreenCaptureKit display lookup, start completion, and delegate stop can
report a denial for any live screen capture attempt. The NSError domain
must equal `SCStreamErrorDomain` and the code must be `UserDeclined`.
Stop completion during teardown, audio, and the permission prompt do not
report evidence.

A denial overrides a true screen preflight in the permission report. A
usable first frame from an attempt begun after the latest denial clears
it. Frames from attempts already in flight cannot clear it. The raw preflight
still controls capture retries, and input uses its separate preflight.
Each attempt has its own identity, even for the same display and capture
settings. Starting another attempt leaves existing streams live. Dropping
a cancelled or replaced attempt or receiving a terminal delegate stop
retires only that attempt. Its later callbacks cannot update the report.

Synthetic tests cover the classifier and attempt state. Actual NSError
delivery and permission changes on macOS require separate runtime validation.
