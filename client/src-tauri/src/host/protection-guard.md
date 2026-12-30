# Host protection lifecycle

Only a confirmed desktop control session can request privacy. Downgrading to
view-only drops the session's desktop eligibility and releases its privacy
and display claims before any fallible status update. It clears previously
reported active or pending privacy for that controller. Other sessions keep
their claims.

Automatic lock requires the preference, an eligible desktop ending or host
shutdown, no recent local activity, and a known unlocked graphical session.
A new session or local input vetoes a queued automatic lock. The ending worker
checks eligibility again after querying the platform and always runs privacy
release once the optional lock attempt returns.

Windows confirms lock with Terminal Services session flags. macOS requires
an explicit lock flag from the graphical session. Linux has no confirmation
probe here, so automatic ending skips the commands. Explicit Linux requests
still use the existing commands and report failure when lock cannot be
confirmed.

The synthetic tests cover decisions and transitions without invoking a
desktop lock or changing the display.

If starting a wait worker fails, the host clears that epoch's reconnect wait
and releases lingering privacy. If starting an ending worker fails, it
releases lingering privacy unless a newer hold superseded it. Both paths skip automatic
lock. Local input cancels the wait before scheduling release. If its worker
cannot start, the existing host async runtime runs the release off the OS input
callback. Further local input still vetoes a queued lock without invalidating
that cleanup. Deferred recovery checks the epoch before requesting release.
The display manager preserves every active privacy holder. Only departure of
the last holder creates a new linger and fences older cleanup under the
display lock. A protected reconnect that drops again keeps its own linger
through the new wait. A view-only session or a manual desktop that declines
privacy vetoes the previous lock without inheriting its linger, even if the
new session disconnects before cleanup.
