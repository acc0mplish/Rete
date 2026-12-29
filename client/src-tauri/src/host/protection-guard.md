# Host protection lifecycle

Only a confirmed desktop control session can request privacy. Downgrading to
view-only drops the session's desktop eligibility and releases its privacy
and display claims before any fallible status update. It clears previously
reported active or pending privacy for that controller. Other sessions keep
their claims.

Automatic lock requires the preference, an eligible desktop ending or host
shutdown, no recent local activity, and a known unlocked graphical session.
A new session or local input invalidates a queued ending. The ending worker
checks eligibility again after querying the platform and always runs privacy
release once the optional lock attempt returns.

Windows confirms lock with Terminal Services session flags. macOS requires
an explicit lock flag from the graphical session. Linux has no confirmation
probe here, so automatic ending skips the commands. Explicit Linux requests
still use the existing commands and report failure when lock cannot be
confirmed.

The synthetic tests cover decisions and transitions without invoking a
desktop lock or changing the display.
