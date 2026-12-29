import Foundation

/// Localized UI strings with English fallback.
enum L {
    static func t(_ key: String) -> String {
        localized(key, preferredLanguages: Locale.preferredLanguages)
    }

    static func t(_ key: String, _ args: CVarArg...) -> String {
        String(format: t(key), arguments: args)
    }

    static func localized(_ key: String, preferredLanguages: [String]) -> String {
        let baseLanguage = preferredLanguages.first?.prefix { $0 != "-" && $0 != "_" }
        if baseLanguage?.lowercased() == "ko", let translation = koTable[key] {
            return translation
        }
        return enTable[key] ?? key
    }

    // MARK: English
    static let enTable: [String: String] = [
        "cancel": "Cancel", "close": "Close", "save": "Save", "delete": "Delete", "done": "Done", "undo": "Undo",
        "copy": "Copy", "copied": "Copied", "share": "Share", "ok": "OK", "on": "On", "off": "Off", "retry": "Retry now",
        "connect": "Connect", "connecting": "Connecting…", "disconnect": "Disconnect", "rename": "Rename", "forget": "Forget",
        "unknown_device": "Unknown device", "hardware": "hardware", "software": "software", "open_settings": "Open Settings",
        "tab_connect": "Remote", "tab_share": "Share", "tab_settings": "Settings",
        "server_online": "Connected to the server", "server_connecting": "Connecting to the server…", "server_offline": "Not connected",
        "server_not_set": "No server configured",
        "connect_title": "Connect to a device", "connect_hint": "6-digit code · connects automatically",
        "control": "Control", "view_only": "View only",
        "control_hint": "See the screen and control the remote device.",
        "view_only_hint": "Watch and listen without controlling the remote device or syncing the clipboard.",
        "connect_paste": "Paste", "connect_no_code_in_clipboard": "No control code in the clipboard",
        "my_devices": "My devices", "my_devices_empty": "Devices you connect to are saved here — one tap to connect next time",
        "device_online": "Device online", "device_offline": "Device offline",
        "device_waiting": "Offline · connects when it's back", "copy_code": "Copy control code",
        "device_delete_title": "Delete device?", "device_delete_text": "Remove “%@” from My devices. You'll need the control code to connect again.",
        "device_deleted": "Deleted “%@”", "device_name_placeholder": "Name",
        "device_auto_privacy": "Start privacy mode when connecting",
        "device_auto_host_mute": "Mute host speakers when connecting",
        "last_connected": "Last connected %@", "session_active": "Connecting · tap to return", "session_live_card": "Remote session · tap to return",
        "setup_server_title": "Set up a server first", "setup_server_body": "Rete connects devices through your own relay server. Enter its address in Settings to get started.",
        "go_settings": "Open Settings",
        "pairing_title": "Enter the pairing code", "pairing_hint": "The 6-digit pairing code shown on the other device (on Rete's home page on a computer, on the Share page on a phone). It remembers this device afterwards.",
        "pairing_label": "Pairing code", "session_safety": "Safety code %@",
        "safety_title": "Check the safety code",
        "safety_intro": "The safety code is not a password or a secret. Each device calculates a code for this connection. Knowing it does not let anyone connect or decrypt the screen.",
        "safety_peer": "Other device", "safety_read_peer": "Check its screen", "safety_encrypted": "Encrypted",
        "safety_relay": "Video and audio are encrypted end to end. Even if you use a relay, it only forwards encrypted data.",
        "safety_check": "The first time you connect, check the safety code on the other device or ask the other person to read it over the phone. Compare all six digits for this connection.",
        "safety_match": "If the codes match, you can continue.",
        "safety_mismatch": "If they differ, disconnect immediately. Someone may be intercepting the connection.",
        "share_intro_title": "Let someone view this device", "share_intro_body": "Once you start sharing, others can see this device's screen and hear its sound by entering the control code and pairing code (needed only the first time) in Rete. Only share them with people you trust.",
        "share_view_only": "Broadcasting this device is view-only. To control another device, connect to it from Remote.",
        "share_paused": "Screen broadcast paused",
        "share_start": "Start sharing the screen", "share_start_hint": "Then tap “Start Broadcast” in the system sheet",
        "share_your_code": "Control code", "share_ready": "Waiting for someone to connect", "share_pairing": "Pairing code",
        "share_pairing_desc": "Devices connecting for the first time also need this pairing code; after that the control code is enough",
        "share_pairing_locked": "Pairing is paused after too many wrong codes. Get a new pairing code to resume", "share_pairing_new": "New pairing code",
        "share_forget_paired": "Forget %d paired devices", "share_forget_paired_title": "Forget paired devices?",
        "share_forget_paired_text": "They'll need the pairing code next time. Devices connected now stay connected.",
        "share_viewers": "Viewing this device", "share_no_viewers": "Nobody is connected yet", "share_kick_all": "Disconnect all",
        "share_kick_text": "Disconnect everyone viewing this device? Paired devices can reconnect later; forget them or change the control code to stop that.",
        "share_new_code": "Change control code", "share_new_code_title": "Change the control code?",
        "share_new_code_text": "The old code stops working immediately, connected devices are disconnected, and devices that saved this one can no longer connect. The pairing code changes too and paired devices are forgotten.",
        "share_stop": "Stop sharing", "share_stop_title": "Stop sharing?", "share_stop_text": "Devices viewing this one will be disconnected.",
        "share_code_message": "Connect to my device with Rete — control code: %@, pairing code (first time only): %@",
        "share_connecting": "Connecting to the server…", "share_sharing": "Sharing the screen", "share_no_group": "This build has no App Group entitlement, so the broadcast extension can't read the settings. Use a signed build.",
        "share_audio_note": "Viewers hear what this device is playing (the microphone is never recorded).",
        "share_stopped_by_user": "Sharing stopped", "share_ext_title": "%@ connected to this device", "share_ext_paired_title": "%@ just paired and connected",
        "share_ext_text": "They can see this device's screen. From %@. Safety code %@: if nobody is in between, they see the same code.",
        "share_ext_failed": "Can't start sharing: %@", "share_ext_no_server": "No server configured. Set one up in Rete's settings first",
        "share_paired_badge": "New",
        "settings_server": "Server", "server_address": "Server address", "server_address_hint": "host:port, e.g. relay.example.com:7383",
        "server_primary": "Primary server", "server_add": "Add server", "server_edit": "Edit server", "server_name": "Label (optional)",
        "server_duplicate": "This server address is already configured.", "server_remove": "Remove server", "server_forget": "Forget remembered certificate",
        "server_multi_hint": "Switch servers and device lists on the Remote tab without interrupting open sessions. Screen sharing always uses the primary server.",
        "server_in_use": "Close sessions on this server or stop sharing before changing connection settings or removing the server.",
        "server_remove_text": "Remove %@ and its certificate record? Saved devices will reappear if you add the same address again.",
        "server_address_invalid": "Use the form host:port", "server_fingerprint": "Certificate fingerprint", "fingerprint_none": "Not set: the certificate is remembered on first connection",
        "fingerprint_learned": "Remembered on first connection (%@)",
        "fingerprint_hint": "The SHA-256 fingerprint printed in the server log (64 hex digits, colons allowed). Leave empty to remember the certificate on first connection",
        "fingerprint_invalid": "The fingerprint should be 64 hexadecimal digits", "settings_this_device": "This device", "device_name": "Device name",
        "device_name_hint": "The name others see when you connect", "settings_current_code": "Currently %@ · the old code stops working when changed",
        "settings_no_code": "No control code yet (assigned when you first share)", "settings_code_reset": "A new control code will be assigned next time you share",
        "settings_paired": "Paired devices", "settings_paired_none": "None yet (first-time devices need the pairing code)",
        "settings_paired_count": "%d devices can connect with just the control code", "settings_remote": "Remote control", "default_quality": "Default quality",
        "touch_mode": "Input mode", "mode_auto": "Automatic", "mode_auto_desc": "Trackpad for computers, touch for phones",
        "mode_trackpad": "Trackpad", "mode_trackpad_desc": "Slide to move the pointer, tap to click — precise control of a computer",
        "mode_touch": "Touch", "mode_touch_desc": "Tap where you want to click, like your own phone",
        "play_audio": "Play the remote sound", "play_audio_desc": "Turn on sound after connecting",
        "av_sync": "Audio/video sync", "av_sync_desc": "Aligns the picture with the sound for videos; adds input latency. Applies while sound is playing",
        "host_mute": "Mute host speakers", "host_mute_desc": "Mute the host’s default output without stopping audio streaming. Restored on disconnect.",
        "host_mute_failed": "Couldn’t mute the host. Check its default output device.",
        "nav_keys": "Navigation keys for phones", "nav_keys_desc": "Show Back, Home and Recents below the picture",
        "local_cursor": "Local cursor while dragging windows", "local_cursor_desc": "Keep drawing the local pointer when the remote draws its cursor into the picture",
        "double_tap_keyboard": "Double-tap edge line for keyboard", "double_tap_keyboard_desc": "Double-tap the edge line to show or hide the keyboard. Tap or swipe inward to open the menu.",
        "settings_data": "Data", "clear_devices": "Clear saved devices", "clear_devices_desc": "%d devices",
        "clear_devices_confirm": "Saved devices from all servers will be removed, including devices on servers you removed.",
        "data_note": "All data (settings, saved devices, this device's control code) stays in Rete's own folder on this device — never backed up, deleted with the app.",
        "settings_about": "About", "version": "Version", "version_value": "%@ · protocol %d", "codec": "Codec",
        "codec_auto": "Automatic", "codec_auto_value": "Automatic (%@)", "show_tips": "Gestures",
        "server_restart_note": "Saving reconnects with the new settings",
        "update_check": "Check for updates", "update_idle": "Not checked yet", "update_checking": "Checking for updates…",
        "update_up_to_date": "Rete is up to date (%@)", "update_available": "Version %@ is available", "update_available_pre": "Pre-release %@ is available",
        "update_download": "Download %@", "update_failed": "Couldn't check for updates: %@",
        "update_channel": "Update channel", "update_channel_stable": "Stable", "update_channel_prerelease": "Pre-release",
        "update_channel_stable_desc": "Only announces released versions (recommended).",
        "update_channel_prerelease_desc": "Also announces versions being tested (-rc): new features sooner, possibly unstable. Switching back to stable doesn't downgrade.",
        "update_auto": "Check automatically", "update_auto_desc": "When you return to Rete, at most every 6 hours",
        "update_ios_note": "iOS doesn't let apps install updates themselves. The released IPA is signed with the publisher's Apple Developer identity; download opens the release page, then install the update through the configured distribution path over the current build.",
        "update_found": "Rete %@ is available", "update_view": "View",
        "preset_saver": "Data saver", "preset_saver_desc": "720p · 24 fps · 1.2 Mbps, for mobile data",
        "preset_balanced": "Balanced", "preset_balanced_desc": "1080p · 30 fps · 4 Mbps",
        "preset_smooth": "Smooth", "preset_smooth_desc": "1080p · 60 fps · 8 Mbps",
        "preset_hd": "HD", "preset_hd_desc": "1440p · 60 fps · 16 Mbps",
        "preset_native": "Native", "preset_native_desc": "Native resolution · 60 fps · 30 Mbps",
        "encoder_info": "%@ %d×%d (%@, %@)",
        "session_connecting": "Connecting to %@…", "session_waiting_video": "Waiting for the picture…", "session_reconnecting": "Connection lost, reconnecting…",
        "session_waiting_host": "%@ is offline", "session_waiting_host_detail": "Connects automatically when it's back online", "session_ended": "Session ended",
        "disconnect_title": "Disconnect?",
        "latency_ms": "%d ms", "path_direct": "Direct", "path_relayed": "Relayed",
        "route_preference": "Connection preference", "route_auto": "Automatic", "route_preferDirect": "Prefer direct", "route_relayOnly": "Relay only",
        "route_auto_hint": "Compare latency and prefer direct when close. Applies to new connections and reconnects.",
        "route_preferDirect_hint": "Use a stable direct path and fall back to the relay if it drops. Applies to new connections and reconnects.",
        "route_relayOnly_hint": "Use the relay without trying a direct connection. Applies to new connections and reconnects.",
        "route_trying": "Trying a direct connection", "route_punch_failed": "Hole punching failed: no matching UDP probes",
        "route_handshake_failed": "Peer traffic detected, direct handshake failed", "route_relay_faster": "Direct available, relay is faster",
        "route_standby": "Direct connected, not in use yet", "route_lost": "Direct lost, back on relay", "route_unavailable": "Direct negotiation unavailable",
        "clipboard_received": "Copied the remote clipboard", "audio_playback_failed": "Can't play sound: %@",
        "menu_keyboard": "Keyboard", "menu_shortcuts": "Shortcuts", "menu_sound": "Sound", "menu_mic": "Microphone",
        "menu_mouse_lock": "Lock mouse", "menu_quality": "Quality", "menu_clipboard": "Clipboard", "menu_displays": "Displays",
        "session_orientation": "Screen orientation", "orientation_remote": "Follow remote screen", "orientation_phone": "Follow iPhone",
        "menu_fit": "Fit screen", "menu_rotate": "Rotate", "menu_help": "Gestures", "menu_files": "Send files",
        "menu_game": "Game controls", "menu_minimize": "Home", "menu_mode": "Input mode", "menu_more": "More",
        "menu_open": "Open remote menu", "menu_swap_edge": "Move to the other edge", "menu_return": "Close menu and return to the remote screen",
        "menu_quick": "Quick", "menu_media": "Media", "menu_input": "Input", "menu_gaming": "Game",
        "menu_keys": "Keys", "menu_gestures": "Help", "menu_audio": "Audio", "menu_pointer": "Pointer",
        "virtual_mouse": "Virtual mouse", "virtual_mouse_desc": "Drag the top bar to move the panel. Swipe up or down in the middle to scroll. To drag, hold the left button and move the pointer with another finger.",
        "hide_keyboard": "Hide keyboard", "display_n": "Display %d", "display_primary": "Main display",
        "clipboard_send": "Send to the remote clipboard", "clipboard_send_desc": "Send the text you copied here so it can be pasted there",
        "clipboard_sent": "Sent to the remote clipboard", "clipboard_type": "Type it", "clipboard_type_desc": "Type the copied text into the remote's focused field",
        "clipboard_empty": "No text in the clipboard",
        "mic_unavailable": "The remote can't take a microphone right now", "mic_busy": "Another device is using the remote microphone", "mic_denied": "Microphone access denied. Allow it in Settings",
        "mic_on_toast": "Microphone on — they can hear you",
        "virtual_title": "Virtual display settings", "virtual_resolution": "Desktop resolution",
        "virtual_primary": "Match host primary display", "virtual_follow": "Follow this screen",
        "virtual_scale": "Windows display scale", "virtual_recommended": "Windows recommended",
        "virtual_apply": "Apply to virtual display",
        "virtual_prepared": "Applies to display isolation or a headless desktop during this session, not physical monitors or the privacy screen.",
        "virtual_applying": "Adjusting virtual display…",
        "virtual_ready": "Current virtual display. Changes may briefly pause video.",
        "virtual_deferred": "To keep the display isolated, the driver won’t restart. This resolution takes effect next time you enable isolation in this session.",
        "virtual_failed": "Couldn’t apply this resolution. Try another size.",
        "virtual_scaleFailed": "Windows couldn’t apply this scale. Try the recommended value or check custom scaling in Windows.",
        "virtual_shared": "Changes are unavailable while multiple controllers share the display.",
        "extension_mode": "Extend display", "extension_short": "Extend",
        "extension_resolution": "Second display resolution",
        "extension_local": "Match this screen", "extension_custom": "Custom",
        "extension_presets": "Choose a resolution preset", "extension_native": "Native",
        "extension_orientation": "Second display orientation", "extension_follow": "Auto-rotate",
        "extension_landscape": "Landscape", "extension_portrait": "Portrait",
        "extension_position": "Second display position", "extension_left": "Left", "extension_right": "Right",
        "extension_above": "Above", "extension_below": "Below",
        "extension_shared": "Position and orientation are locked while sharing this display.",
        "extension_update": "Update the host to move and rotate the second display.",
        "extension_width": "Width (px)", "extension_height": "Height (px)",
        "extension_invalid": "Use whole numbers from 320 to 8192 and no more than 8192 × 4320 pixels in total.",
        "extension_off": "Use this device as an extra monitor without changing what you see on the computer",
        "extension_starting": "Adding a display. The picture will switch automatically",
        "extension_privacy": "Turn off privacy mode and reconnect to extend the display.",
        "extension_failed": "Could not extend at this resolution. Check that the main display is on and other second display sessions use the same resolution, then reconnect.",
        "problem_extension_unavailable": "Use a Mac or a Windows host with Rete and the virtual display driver installed for all users. Update Rete on both devices.",
        "privacy_toggle": "Privacy mode",
        "privacy_off": "Isolates the remote monitors or covers them with a privacy screen, as set on the host. The privacy screen doesn't hide the lock screen or UAC prompts, or block local input when using USB HID",
        "privacy_off_mac": "Blanks all of the remote Mac's displays and disables its keyboard, mouse and trackpad, so only you can see and control it. Turns off by itself after you disconnect",
        "privacy_starting": "Waiting for privacy mode. The privacy screen doesn't cover the lock screen or UAC prompts", "privacy_starting_mac": "Turning on",
        "privacy_on": "On: the remote keyboard and mouse are disabled. Turns off when you disconnect; if the connection drops, waits 30 seconds for you to reconnect",
        "privacy_screen_only": "Privacy screen on. USB HID is preferred, so the keyboard and mouse at the remote computer still work",
        "privacy_failed": "Privacy mode is off. The remote screen may still be visible (%@)",
        "privacy_unavailable": "The selected privacy method is unavailable. Isolation requires the virtual display driver. On Windows 10 2004 or later, choose Privacy screen in Settings → This device on the host",
        "privacy_unavailable_mac": "Privacy mode is unavailable on the remote Mac. Allow Rete in System Settings → Privacy & Security → Accessibility on that Mac",
        "privacy_not_allowed": "Privacy mode is disabled on the remote computer",
        "privacy_not_started": "Privacy mode is off. The remote screen may still be visible.",
        "privacy_note": "Someone at the remote computer can end privacy mode by disconnecting it from the network or restarting it",
        "gamepads": "Gamepads", "gamepad_toggle": "Plug gamepads into the remote computer",
        "gamepad_ready": "Each gamepad connected here shows up on the remote computer as an Xbox 360 controller. Games can make it vibrate",
        "gamepad_no_driver_windows": "The remote computer needs the gamepad driver usbip-win2: run the Rete installer there again and choose to install it (or get it from github.com/vadimgrn/usbip-win2/releases). No need to restart Rete",
        "gamepad_no_driver_linux": "The remote computer has neither uinput nor vhci-hcd: run sudo modprobe uinput there",
        "gamepad_no_permission": "Rete on the remote computer can't use /dev/uinput: install Steam's controller rules (steam-devices) or add the udev rule from the Rete docs",
        "gamepad_failed": "The remote computer couldn't plug in a virtual gamepad (%@). It tries again when you use the gamepad",
        "gamepad_unsupported": "The remote computer can't take gamepads", "gamepad_unsupported_mac": "The remote is a Mac: macOS doesn't allow virtual gamepads",
        "gamepad_none": "Press a button on a gamepad connected to this device to use it", "gamepad_no_rumble": "Can't vibrate",
        "gamepad_refused": "The gamepad isn't sent to the remote computer: %@",
        "gamepad_screen": "On-screen gamepad (game keys)",
        "gamepad_screen_off": "To send gamepad input, turn on Gamepads in Game → Gamepads.",
        "gamepad_screen_unknown": "The on-screen gamepad isn't sent: Rete on the remote computer is too old for gamepads, update it there",
        "view_only_host": "The remote is an iPhone / iPad: view only",
        "view_only_locked": "Host allows viewing only",
        "files_sent": "Put on the remote clipboard — paste it there", "files_received": "The remote copied %d items",
        "files_save": "Save to Files", "files_saved": "Saved to Files › On My iPhone › Rete", "files_failed": "Couldn't save %@",
        "files_saving": "Receiving…",
        "pointer_locked": "Mouse locked · hold Esc or use the menu to release",
        "tips_trackpad": "Trackpad mode", "tips_touch": "Touch mode", "tips_phone": "Controlling a phone",
        "tips_menu": "Tap the edge line or swipe inward to open the menu. Drag it up or down to move it, or hold to switch sides. Swipe outward, tap × or tap outside to close.",
        "g_menu_keyboard": "Quick → Keyboard",
        "g_slide": "One-finger slide", "g_tap": "Tap", "g_long_press": "Long press", "g_hold_release": "Hold, then release", "g_hold_slide": "Hold, then slide", "g_two_tap": "Two-finger tap",
        "g_two_slide": "Two-finger drag", "g_pinch": "Pinch", "g_three_tap": "Three-finger tap", "g_move_pointer": "Move the pointer",
        "g_left_click": "Left click (tap twice = double-click)", "g_right_click": "Right click", "g_click_there": "Click there",
        "g_right_click_there": "Right-click there", "g_drag": "Drag with the left button (select text, move windows)", "g_scroll": "Scroll (with inertia)",
        "g_zoom": "Zoom (the picture follows the pointer)", "g_zoom_pan": "Zoom / move the picture", "g_keyboard": "Show / hide the keyboard",
        "g_same_as_phone": "Goes straight to the remote phone", "g_mouse": "Mouse and keyboard", "g_mouse_desc": "Map to the remote mouse and keyboard; on iPad the mouse can be locked for games",
        "game_show": "Show game controls", "game_show_desc": "Hold a button to hold its key; elsewhere works as usual, and dragging turns the view when a game hides the cursor",
        "game_layouts": "Layouts", "game_no_layouts": "No layouts yet — create one", "game_new": "New layout", "game_edit": "Edit layout",
        "game_new_title": "Start from a template", "game_duplicate": "Duplicate", "game_layout_name": "Layout name",
        "game_delete_title": "Delete “%@”?", "game_copy_name": "%@ copy",
        "game_tpl_shooter": "Shooter (WASD)", "game_tpl_shooter_desc": "Stick (push to the edge to sprint), fire (hold and drag to aim), aim, jump, crouch, reload, weapons 1–3",
        "game_tpl_skills": "Skills (MOBA / ARPG)", "game_tpl_skills_desc": "Q W E R, D F, items 1–4, B, Space; tap the picture to click",
        "game_tpl_arrows": "Arrow keys (platformers / emulators)", "game_tpl_arrows_desc": "Arrow-key stick, Z X C, Space, Enter, Esc",
        "game_tpl_gamepad": "Gamepad (Xbox)", "game_tpl_gamepad_desc": "An on-screen Xbox 360 controller: both sticks, D-pad, A B X Y, LB RB LT RT, Back, Start. The remote computer needs to take gamepads",
        "game_tpl_blank": "Blank", "game_tpl_blank_desc": "Add your own buttons",
        "game_add": "Add", "game_layout_settings": "Layout settings", "game_edit_hint": "Drag to place · pinch to resize · tap to edit",
        "game_discard_title": "Discard changes?", "game_discard_text": "Changes to this layout won't be saved.", "game_discard": "Discard",
        "game_key": "Button", "game_stick": "Stick", "game_sends": "Sends", "game_change": "Change", "game_label": "Label",
        "game_label_hint": "Leave empty to show the key name", "game_mode": "Behavior", "game_mode_hold": "Hold", "game_mode_toggle": "Tap to toggle",
        "game_look": "Drag to turn the view", "game_look_desc": "While held, e.g. aim while firing", "game_size": "Size",
        "game_stick_keys": "Directions", "game_sprint": "Extra key at the edge", "game_sprint_none": "None",
        "game_floating": "Start where you touch", "game_floating_desc": "No need to hit the center of the stick",
        "game_pad_dpad": "D-pad", "game_pad_left_stick": "Left stick", "game_pad_right_stick": "Right stick",
        "game_pad_note": "Gamepad controls go to a virtual Xbox 360 controller on the remote computer (like a gamepad connected here), so it needs to take gamepads (Windows: usbip-win2)",
        "game_opacity": "Opacity", "game_look_speed": "Look sensitivity", "game_haptics": "Vibrate on press",
        "game_pick_title": "Choose keys", "game_pick_combo": "Combination (up to 3 keys, pressed together in order)",
        "game_group_mouse": "Mouse", "game_group_common": "Common", "game_group_letters": "Letters", "game_group_digits": "Digits",
        "game_group_function": "Function keys", "game_group_nav": "Navigation & editing", "game_group_symbols": "Symbols", "game_group_pad": "Gamepad (Xbox)",
        "game_mouse_left": "Left", "game_mouse_right": "Right", "game_mouse_middle": "Middle", "game_wheel_up": "Wheel ↑", "game_wheel_down": "Wheel ↓",
        "game_duplicate_item": "Duplicate", "game_empty_layout_hint": "No buttons yet — tap + above to add one", "game_tip": "Hold a button to hold its key; drag on empty space to turn the view when a game hides the cursor. Game → Game controls → Edit layout to arrange them.",
        "shortcut_add": "Add shortcut", "shortcut_edit": "Edit shortcut", "shortcut_manage": "Edit", "shortcut_name": "Name", "shortcut_keys": "Keys", "shortcut_pick": "Choose keys",
        "shortcut_move_up": "Move up", "shortcut_move_down": "Move down",
        "shortcut_pick_hint": "Choose up to 4 keys to press together (modifiers such as Ctrl and ⌘ go first automatically)",
        "combo_ctrl_alt_del": "Ctrl + Alt + Del", "combo_alt_tab": "Alt + Tab switch windows", "combo_win": "Win Start menu",
        "combo_win_d": "Win + D show desktop", "combo_win_e": "Win + E File Explorer", "combo_win_l": "Win + L lock",
        "combo_alt_f4": "Alt + F4 close window", "combo_task_manager": "Ctrl + Shift + Esc Task Manager", "combo_copy": "Ctrl + C copy",
        "combo_paste": "Ctrl + V paste", "combo_undo": "Ctrl + Z undo", "combo_print_screen": "PrintScreen screenshot",
        "combo_cmd_tab": "⌘ + Tab switch apps", "combo_spotlight": "⌘ + Space Spotlight", "combo_mission_control": "⌃ + ↑ Mission Control",
        "combo_cmd_w": "⌘ + W close window", "combo_cmd_q": "⌘ + Q quit app", "combo_force_quit": "⌘ + ⌥ + Esc force quit",
        "combo_lock_mac": "⌃ + ⌘ + Q lock screen", "combo_screenshot_mac": "⌘ + ⇧ + 5 screenshot", "combo_copy_mac": "⌘ + C copy",
        "combo_paste_mac": "⌘ + V paste", "combo_undo_mac": "⌘ + Z undo",
        "action_back": "Back", "action_home": "Home", "action_recents": "Recents", "action_notifications": "Notifications",
        "action_quickSettings": "Quick settings", "action_screenshot": "Screenshot", "action_lockScreen": "Lock screen", "action_powerMenu": "Power menu",
        "action_volumeUp": "Volume +", "action_volumeDown": "Volume −",
        "notice_no_displays": "The remote has no display to capture",
        "notice_wayland": "Wayland screen sharing failed. Check the sharing mode and compositor support on the remote computer. For portal sharing, also check PipeWire and gstreamer1.0-pipewire, then reconnect",
        "notice_wayland_waiting": "Waiting for someone at the remote computer to select a screen and allow sharing in the system dialog",
        "notice_wayland_input": "Full keyboard and mouse control is unavailable. Check the Wayland sharing mode, input permissions and compositor support on the remote computer",
        "notice_capture_failed": "Screen capture failed on the remote, retrying: %@", "notice_audio_failed": "The remote can't capture sound: %@",
        "notice_android_no_input": "Remote control (the accessibility service) isn't enabled on the remote phone: view only",
        "notice_mac_no_screen_input": "The remote Mac hasn't allowed Rete “Screen & System Audio Recording” and “Accessibility”: no picture, no sound, no control",
        "notice_mac_no_input": "The remote Mac hasn't allowed Rete “Accessibility”: keyboard and mouse don't work",
        "notice_mac_no_screen": "The remote Mac hasn't allowed Rete “Screen & System Audio Recording”: no picture or sound",
        "notice_mac_awdl": "The remote Mac is on Wi-Fi, and AirDrop, AirPlay and similar features keep borrowing its wireless card, so the picture may stutter now and then. Plug it into Ethernet, or turn on “Pause AirDrop during remote control” in Rete's menu bar menu on that Mac",
        "notice_windows_to_go": "The remote computer's Windows is marked as Windows To Go, so Windows won't let apps use the graphics card to encode: the picture is software-encoded, with a low frame rate. If it doesn't boot from a USB drive (setup tools and cloned systems often leave this mark), set PortableOperatingSystem under HKLM\\SYSTEM\\CurrentControlSet\\Control to 0 in its registry, then restart it",
        "problem_server_unreachable": "Can't reach the server: %@",
        "problem_cert_mismatch": "The certificate differs from the saved or remembered fingerprint. The connection may be intercepted. If you have confirmed the server changed certificates, enter the new fingerprint in Settings.",
        "problem_incompatible_update_app": "Incompatible with the server: the server is newer, please update Rete",
        "problem_incompatible_update_server": "Incompatible with the server: the server is older, please update it",
        "problem_server_lost": "Lost the connection to the server: %@", "problem_not_connected": "Not connected to the server yet, try again shortly",
        "problem_invalid_code": "The control code is 6 digits", "problem_code_not_found": "Unknown control code, or the device is offline",
        "problem_rate_limited": "Too many attempts, try again later", "problem_host_busy": "The remote has too many connected devices",
        "problem_server_timeout": "The server didn't respond", "problem_host_offline": "The remote is offline",
        "problem_host_key_changed": "The remote's identity changed since last time: Rete may have been reinstalled there, or someone is impersonating it. Once you're sure it was reinstalled, pair again with its current pairing code",
        "problem_pairing_required": "First connection to this device: enter its pairing code (on Rete's home page on a computer, on the Share page on a phone)",
        "problem_pairing_failed": "Wrong pairing code — check the code shown on the other device",
        "problem_pairing_unavailable": "Pairing is paused on the remote (too many wrong codes): ask them to get a new pairing code",
        "problem_peer_incompatible_update_app": "Incompatible with the remote: it's newer, please update Rete here",
        "problem_peer_incompatible_update_peer": "Incompatible with the remote: it's older, ask them to update Rete",
        "problem_application_unavailable": "The remote device does not support remote applications.",
        "problem_terminal_unavailable": "The remote doesn't offer a remote terminal (its user can turn on “Allow remote terminal” in Rete's Settings → This device), or it can't (phones)",
        // Remote terminal (no screen, see Terminal/)
        "terminal": "Terminal", "terminal_open": "Open a terminal (no screen)",
        "terminal_connect_hint": "Run commands on a computer without streaming its screen.",
        "terminal_live_card": "Terminal × %d · tap to return", "terminal_opening": "Opening the terminal…",
        "terminal_exited": "The program in the terminal exited", "terminal_exited_code": "The program in the terminal exited (exit code %d)",
        "terminal_failed": "Can't open the terminal", "terminal_restart": "Open the terminal again",
        "terminal_gap": "… some output while disconnected was too much to keep …", "terminal_new_shell": "(The previous terminal is gone, this is a new one)",
        "terminal_new_tab": "New terminal", "terminal_rename": "Rename tab", "terminal_too_long": "Too long. Send in smaller parts.",
        "terminal_font_smaller": "Smaller text", "terminal_font_larger": "Larger text", "terminal_font_size": "Text size %d",
        "terminal_copy": "Copy text", "terminal_copy_hint": "Select the part you want, or copy it all", "terminal_copy_all": "Copy all",
        "terminal_copy_empty": "Nothing to copy yet", "terminal_paste": "Paste", "terminal_bottom": "Jump to the latest output",
        "terminal_minimize": "Back (the terminal stays open)", "terminal_close": "End terminal", "terminal_close_title": "End the terminal?",
        "terminal_close_text": "Programs running in the terminal on “%@” will end.", "terminal_disconnect": "Disconnect and keep all terminals",
        "terminal_close_all_text": "Terminal tabs on “%@” (%d) will keep running and resume next time you connect.",
        "terminal_help": "Tap + for another shell (up to 8 per computer). Tap a tab to switch, hold to rename. A green dot means new output. Back keeps all tabs running.\n\nSwipe to scroll, pinch to zoom and long-press to copy. Ctrl and Alt apply to the next key (tap twice to lock). Reconnects automatically.",
        "terminal_error_unavailable": "The remote computer can't open a terminal (%@)",
        "terminal_error_no_user": "Nobody is signed in on the remote computer (it's at the sign-in screen): the terminal runs as the signed-in user",
        "terminal_error_too_many": "Too many terminals are open on the remote computer, close some first", "terminal_error_expired": "The terminal to resume is gone",
        "terminal_error_spawn_failed": "Couldn't start the shell: %@",
        "problem_host_ended": "The remote ended the session", "problem_host_unresponsive": "The remote isn't responding", "problem_kicked": "The remote disconnected you",
        "problem_code_changed": "The remote changed its control code", "problem_session_ended": "The session ended", "problem_no_session": "No such session",
        "problem_failed": "Something went wrong: %@",
    ]
}

/// 问题、提示的文字（与 Android 的 Messages.kt 相同的规则）
enum Messages {
    /// 远程终端开不了的原因（Rust 的 `TermError`，不认识的当作 unavailable）
    static func termError(_ error: String, detail: String?) -> String {
        switch error {
        case "noUser": return L.t("terminal_error_no_user")
        case "tooMany": return L.t("terminal_error_too_many")
        case "expired": return L.t("terminal_error_expired")
        case "spawnFailed": return L.t("terminal_error_spawn_failed", detail ?? "—")
        default: return L.t("terminal_error_unavailable", detail ?? "—")
        }
    }

    static func problem(_ p: Problem) -> String {
        let d = p.detail ?? ""
        switch p.kind {
        case "serverUnreachable": return L.t("problem_server_unreachable", d)
        case "certMismatch": return L.t("problem_cert_mismatch")
        case "incompatible":
            return (p.server ?? 0) > (p.client ?? 0) ? L.t("problem_incompatible_update_app") : L.t("problem_incompatible_update_server")
        case "serverLost": return L.t("problem_server_lost", d)
        case "notConnected": return L.t("problem_not_connected")
        case "invalidCode": return L.t("problem_invalid_code")
        case "codeNotFound": return L.t("problem_code_not_found")
        case "rateLimited": return L.t("problem_rate_limited")
        case "hostBusy": return L.t("problem_host_busy")
        case "serverTimeout": return L.t("problem_server_timeout")
        case "hostOffline": return L.t("problem_host_offline")
        case "hostKeyChanged": return L.t("problem_host_key_changed")
        case "pairingRequired": return L.t("problem_pairing_required")
        case "pairingFailed": return L.t("problem_pairing_failed")
        case "pairingUnavailable": return L.t("problem_pairing_unavailable")
        case "peerIncompatible":
            return (p.peer ?? 0) > (p.ours ?? 0) ? L.t("problem_peer_incompatible_update_app") : L.t("problem_peer_incompatible_update_peer")
        case "terminalUnavailable": return L.t("problem_terminal_unavailable")
        case "applicationUnavailable": return L.t("problem_application_unavailable")
        case "extensionUnavailable": return L.t("problem_extension_unavailable")
        case "hostEnded": return L.t("problem_host_ended")
        case "hostUnresponsive": return L.t("problem_host_unresponsive")
        case "kicked": return L.t("problem_kicked")
        case "codeChanged": return L.t("problem_code_changed")
        case "sessionEnded": return L.t("problem_session_ended")
        case "noSession": return L.t("problem_no_session")
        default: return L.t("problem_failed", d.isEmpty ? p.kind : d)
        }
    }

    static func notice(_ n: Notice, host: OsKind) -> String? {
        switch n.kind {
        case "noDisplays": return L.t("notice_no_displays")
        case "wayland": return L.t("notice_wayland")
        case "captureFailed": return L.t("notice_capture_failed", n.detail ?? "")
        case "audioFailed": return L.t("notice_audio_failed", n.detail ?? "")
        case "missingPermissions":
            if host == .android { return n.input ? L.t("notice_android_no_input") : nil }
            if host == .linux {
                if n.screen { return L.t("notice_wayland_waiting") }
                return n.input ? L.t("notice_wayland_input") : nil
            }
            if n.screen && n.input { return L.t("notice_mac_no_screen_input") }
            if n.input { return L.t("notice_mac_no_input") }
            if n.screen { return L.t("notice_mac_no_screen") }
            return nil
        case "awdl": return n.active ? L.t("notice_mac_awdl") : nil
        case "windowsToGo": return L.t("notice_windows_to_go")
        default: return nil
        }
    }
}
