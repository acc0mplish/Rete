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

## Required desktop input protection

Set `require_input_protection = true` to require confirmed privacy for ordinary
desktop input. The default is false. The requirement neither enables privacy
nor grants access. View-only, application and dedicated extension sessions
retain their own input rules. Only `On` confirms protection. Denials use
`HostMsg::Privacy` with the known state and detail `input-protection-required`.
An unsupported or unknown state is reported as unavailable. A disabled
privacy policy remains `NotAllowed`.

The privacy watch carries a loss epoch. A session observes loss before handling
fresh input, neutralizes gamepads and queues key release. The input worker
rechecks the epoch and state before each adapter call and each text piece.
An in-flight synchronous adapter call can finish. Reacquiring protection only
authorizes fresh requests. Release commands and disconnect cleanup bypass the
requirement.

The same opt-in gates clipboard text, images and file offers for ordinary
desktop control. The host requires input to be enabled, a confirmed session,
and an open privacy watch reporting `On`. Linux clipboard sync also needs
a nonempty `DISPLAY`. The session reads current privacy before polling or
applying inbound clipboard data, even if the watch notification is still
pending. The host acknowledges denied inbound offers to unblock the file
channel and uses the existing privacy status and reason.

On Windows and Linux, the platform placement queue cannot recheck a guarded
session's authority at the end of the queue. For opt-in guarded sessions,
incoming ordinary file offers are currently rejected before placement.
The host sends `Ready` to release the sender's wait. This acknowledges the
offer without placing files. Clipboard text and image offers remain
eligible while the session's authority is current.

For guarded file-list reads, the Windows service uses the existing logged-in
tray RPC and checks session authority before the call and after it returns.
A missing tray or stale authority yields no file list. There is no local
SYSTEM fallback for guarded file-list reads.

A privacy loss invalidates the session's clipboard ticket and discards its
sync instance, even when the watch skips straight to a later `On`. The host
withdraws its prior outgoing offer through `Files::withdraw`. Returning to
`On` creates a new guarded sync instance. That instance must establish its
baseline before emitting updates to avoid sending copies made during the gap. Outbound updates are checked again before
publication, including after asynchronous file-provider preparation. Loss
during preparation cancels publication of that result.

A synchronous OS call already in flight may finish. Withdrawing an offer
clears its pending announcement. It does not implicitly revoke downloads
through the separate file-transfer channel or recover data already delivered.

Pending file approvals retain a weak reference to the original clipboard
generation. A grant checks the live role, module and generation before
resuming transfers. A stale offer gets a denial and `Ready`. Approval
covers module access only and does not confirm OS placement. File placement
uses the checked instance without obtaining a replacement. Desktop shutdown
synchronously invalidates the current generation and withdraws offers when
the driver loop exits, before microphone release or pipeline cleanup can
suspend. Cleanup requests cannot recreate the clipboard. A delayed or failed
microphone release leaves the clipboard revoked. The platform microphone
release attempt still precedes release of the exclusive arbiter lease.

On both terminal paths, the host cancels the existing desktop or selected
window input queue before revoking clipboard and awaiting microphone
deactivation. Queued events and remaining text pieces are discarded when
the input worker observes cancellation. Desktop also requests neutral state
for active protected gamepads. Cleanup creates no devices before confirmation.
Desktop keeps the cancelled injector handle so it can still process
microphone deactivation. Stop retains its cleanup fallback, and repeating
input revocation leaves the queue closed and does not repeat gamepad release.
An adapter call already in flight can finish. The host does not wait for the
input worker to release held keys and buttons, and OS-side release timing is
not guaranteed.

The session reader returns NoControl until input is enabled. Pending and
screen-only Wayland shares skip microphone probes, retries and protection
warnings. Control enables a fresh probe. Off always releases the microphone.
When privacy is required, explicit enable binds the lease and retries to
the current epoch. Loss, watch closure or revocation retires the packet
input and lease. Recovery requires a fresh user toggle.

The link reads the current protection epoch from the desktop watch. If
loss and recovery coalesce into a single On report, a failed microphone
report with `input-protection-required` still turns forwarding off. Returning
to the foreground cannot restart it. For a pending protected request, an
Allow that is not bound to that request grants module access only. The
user must explicitly turn forwarding on again under current protection.
